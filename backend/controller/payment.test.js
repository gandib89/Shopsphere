import assert from "node:assert/strict";
import test from "node:test";

import { confirmOrderCore } from "./order.js";
import { computeCheckoutAmount, processEsewaEvent } from "./payment.js";

// ─── computeCheckoutAmount ─────────────────────────────────────────────────────
// This number becomes the actual eSewa charge — see checkout()'s comment on why grouped vs
// single orders apply the promo discount differently.

test("computeCheckoutAmount sums plain order totals for a single (non-grouped) order", () => {
  const amount = computeCheckoutAmount([{ totalPrice: 1500, promoDiscountAmount: null }], false);
  assert.equal(amount, 1500);
});

test("computeCheckoutAmount ignores promoDiscountAmount for a single order (already baked into totalPrice)", () => {
  // If this subtracted the discount again here, the customer would be double-discounted.
  const amount = computeCheckoutAmount([{ totalPrice: 1500, promoDiscountAmount: 200 }], false);
  assert.equal(amount, 1500);
});

test("computeCheckoutAmount sums across a group and subtracts the discount once", () => {
  const orders = [
    { totalPrice: 1000, promoDiscountAmount: 100 },
    { totalPrice: 500, promoDiscountAmount: 0 },
  ];
  const amount = computeCheckoutAmount(orders, true);
  assert.equal(amount, 1400); // 1500 - 100, not 1500 - 100 - 100
});

test("computeCheckoutAmount never goes negative even if a discount exceeds the total", () => {
  const amount = computeCheckoutAmount([{ totalPrice: 100, promoDiscountAmount: 9999 }], true);
  assert.equal(amount, 0);
});

// ─── processEsewaEvent ──────────────────────────────────────────────────────────
const createFakePaymentClient = (payment) => {
  const state = { payment: payment ? { ...payment } : null, events: [] };
  return {
    state,
    payment: {
      findUnique: async () => (state.payment ? { ...state.payment } : null),
    },
    $transaction: async (fn) => {
      const tx = {
        paymentEvent: {
          create: async ({ data }) => {
            if (state.events.some((e) => e.gatewayEventId && e.gatewayEventId === data.gatewayEventId)) {
              const err = new Error("duplicate gateway event");
              err.code = "P2002";
              throw err;
            }
            state.events.push(data);
            return { ...data };
          },
        },
        payment: {
          update: async ({ data }) => {
            Object.assign(state.payment, data);
            return { ...state.payment };
          },
        },
      };
      return fn(tx);
    },
  };
};

test("processEsewaEvent reports unknown_transaction for a transaction with no Payment row", async () => {
  const client = createFakePaymentClient(null);
  const result = await processEsewaEvent("tx-missing", {}, { client, checkStatus: async () => { throw new Error("should not be called"); } });
  assert.deepEqual(result, { ok: false, reason: "unknown_transaction" });
});

test("processEsewaEvent is a no-op (idempotent) once a payment is no longer Initiated", async () => {
  const client = createFakePaymentClient({ transactionUuid: "tx1", status: "Succeeded", orderId: "o1" });
  const confirmOrder = async () => { throw new Error("must not re-confirm"); };
  const result = await processEsewaEvent("tx1", {}, { client, checkStatus: async () => { throw new Error("must not re-check"); }, confirmOrder });
  assert.equal(result.alreadyProcessed, true);
  assert.equal(result.payment.status, "Succeeded");
});

test("processEsewaEvent marks Succeeded and confirms the order when eSewa's own status check says COMPLETE", async () => {
  const client = createFakePaymentClient({ transactionUuid: "tx2", status: "Initiated", orderId: "o2", productCode: "EPAYTEST", amount: 1000 });
  let confirmedOrderId = null;
  const confirmOrder = async (orderId) => { confirmedOrderId = orderId; };
  const checkStatus = async () => ({ status: "COMPLETE", ref_id: "REF123" });

  const result = await processEsewaEvent("tx2", { source: "success_redirect" }, { client, checkStatus, confirmOrder });

  assert.equal(result.ok, true);
  assert.equal(result.payment.status, "Succeeded");
  assert.equal(client.state.payment.status, "Succeeded");
  assert.equal(client.state.payment.gatewayRefId, "REF123");
  assert.equal(confirmedOrderId, "o2");
});

test("processEsewaEvent marks Failed and does NOT confirm the order when eSewa reports it canceled", async () => {
  const client = createFakePaymentClient({ transactionUuid: "tx3", status: "Initiated", orderId: "o3", productCode: "EPAYTEST", amount: 1000 });
  const confirmOrder = async () => { throw new Error("must not confirm a failed payment"); };
  const checkStatus = async () => ({ status: "CANCELED" });

  const result = await processEsewaEvent("tx3", {}, { client, checkStatus, confirmOrder });

  assert.equal(result.payment.status, "Failed");
  assert.equal(client.state.payment.status, "Failed");
});

test("processEsewaEvent treats a redelivered/duplicate gateway callback as already-processed", async () => {
  // Simulates the race the try/catch(P2002) branch exists for: our own top-of-function read
  // still saw "Initiated", but by the time our transaction tries to insert the PaymentEvent,
  // a concurrent callback for the same transaction has already committed both that row and
  // the payment-status update — Postgres reports the unique-constraint collision right then.
  const state = { payment: { transactionUuid: "tx4", status: "Initiated", orderId: "o4", productCode: "EPAYTEST", amount: 1000 }, events: [] };
  const client = {
    payment: { findUnique: async () => ({ ...state.payment }) },
    $transaction: async (fn) => fn({
      paymentEvent: {
        create: async () => {
          // The concurrent transaction's commit becomes visible right as ours collides.
          state.payment.status = "Succeeded";
          const err = new Error("duplicate gateway event");
          err.code = "P2002";
          throw err;
        },
      },
      payment: { update: async () => { throw new Error("must not reach update on a losing insert"); } },
    }),
  };

  let confirmCalls = 0;
  const confirmOrder = async () => { confirmCalls += 1; };
  const checkStatus = async () => ({ status: "COMPLETE" });

  const result = await processEsewaEvent("tx4", {}, { client, checkStatus, confirmOrder });

  assert.equal(result.alreadyProcessed, true);
  assert.equal(result.payment.status, "Succeeded");
  // Confirmation runs before Succeeded is published. confirmOrderCore atomically claims a
  // Pending order, so a stale concurrent caller is safe and becomes a no-op there.
  assert.equal(confirmCalls, 1);
});

// Runs the real confirmOrderCore. $transaction rolls back on throw, as Postgres does.
const createFakeShop = (stock) => {
  const state = {
    stock: { ...stock },
    orders: Object.keys(stock).map((productId, i) => ({
      id: `o${i + 1}`, productId, quantity: 1, status: "Pending", orderGroupId: "g1", email: "buyer@example.test",
    })),
    payment: { transactionUuid: "tx", status: "Initiated", orderId: "o1", productCode: "EPAYTEST", amount: 1000 },
    events: [],
  };
  const matches = (row, where) => Object.entries(where).every(([key, value]) =>
    value?.in ? value.in.includes(row[key]) : row[key] === value);
  const withProduct = (row) => (row ? { ...row, product: { id: row.productId } } : null);
  const db = {
    state,
    failingProduct: null,
    order: {
      findUnique: async ({ where }) => withProduct(state.orders.find((o) => matches(o, where))),
      findMany: async ({ where }) => state.orders.filter((o) => matches(o, where)).map(withProduct),
      updateMany: async ({ where, data }) => {
        const rows = state.orders.filter((o) => matches(o, where));
        rows.forEach((o) => Object.assign(o, data));
        return { count: rows.length };
      },
      update: async ({ where, data }) => withProduct(Object.assign(state.orders.find((o) => matches(o, where)), data)),
    },
    product: {
      findUnique: async ({ where }) => ({ id: where.id, quantity: state.stock[where.id], colorVariants: [], storageVariants: [] }),
      updateMany: async ({ where, data }) => {
        if (where.id === db.failingProduct) throw new Error("database error");
        if (state.stock[where.id] < where.quantity.gte) return { count: 0 };
        state.stock[where.id] += data.quantity.increment;
        return { count: 1 };
      },
    },
    revenue: { findFirst: async () => null },
    cart: { findFirst: async () => null },
    payment: {
      findUnique: async () => ({ ...state.payment }),
      update: async ({ data }) => Object.assign(state.payment, data),
    },
    paymentEvent: {
      create: async ({ data }) => {
        if (state.events.some((e) => e.gatewayEventId === data.gatewayEventId)) {
          throw Object.assign(new Error("duplicate gateway event"), { code: "P2002" });
        }
        state.events.push(data);
        return data;
      },
    },
    $transaction: async (fn) => {
      const before = structuredClone(state);
      try {
        return await fn(db);
      } catch (error) {
        Object.assign(state, before);
        throw error;
      }
    },
  };
  return db;
};

const settle = (db, status = "COMPLETE") => processEsewaEvent("tx", {}, {
  client: db,
  checkStatus: async () => ({ status }),
  confirmOrder: (orderId) => confirmOrderCore(orderId, db),
});
const orderStatuses = (db) => db.state.orders.map((o) => o.status);

test("a database error while confirming leaves the payment open and every order Pending, so the same result settles it later", async () => {
  const db = createFakeShop({ p1: 5, p2: 5 });
  db.failingProduct = "p2";

  await assert.rejects(settle(db), /database error/);
  assert.equal(db.state.payment.status, "Initiated");
  assert.equal(db.state.events.length, 0);
  assert.deepEqual(orderStatuses(db), ["Pending", "Pending"]);
  assert.deepEqual(db.state.stock, { p1: 5, p2: 5 });

  db.failingProduct = null;
  await settle(db);
  assert.equal(db.state.payment.status, "Succeeded");
  assert.deepEqual(orderStatuses(db), ["Confirmed", "Confirmed"]);
  assert.deepEqual(db.state.stock, { p1: 4, p2: 4 });
});

test("stock that ran out before payment cancels the whole group, takes no stock and keeps the payment Succeeded", async () => {
  const db = createFakeShop({ p1: 5, p2: 0 });

  const result = await settle(db);

  assert.equal(result.payment.status, "Succeeded");
  assert.equal(db.state.payment.status, "Succeeded");
  assert.deepEqual(orderStatuses(db), ["Cancelled", "Cancelled"]);
  assert.deepEqual(db.state.stock, { p1: 5, p2: 0 });
  assert.equal(db.state.events.length, 1);
  assert.equal(db.state.events[0].payload.soldOut, true);

  assert.equal((await settle(db)).alreadyProcessed, true);
  assert.equal(db.state.events.length, 1);
});

test("confirmOrderCore leaves a sold-out order Pending when no payment asked for it", async () => {
  const db = createFakeShop({ p1: 0 });

  const { confirmedOrders, errors } = await confirmOrderCore("o1", db);

  assert.equal(confirmedOrders.length, 0);
  assert.match(errors[0], /not enough stock/i);
  assert.deepEqual(orderStatuses(db), ["Pending"]);
});

test("a non-final or unknown eSewa status leaves the payment open, and a later COMPLETE settles it", async () => {
  for (const status of ["PENDING", "AMBIGUOUS", "PARTIAL_REFUND", "SOMETHING_NEW", null]) {
    const db = createFakeShop({ p1: 5 });

    await settle(db, status);
    const repeated = await settle(db, status);
    assert.equal(repeated.payment.status, "Initiated", `${status}`);
    assert.equal(db.state.events.length, 0, `${status}`);
    assert.deepEqual(orderStatuses(db), ["Pending"], `${status}`);

    await settle(db);
    assert.equal(db.state.payment.status, "Succeeded", `${status}`);
    assert.deepEqual(orderStatuses(db), ["Confirmed"], `${status}`);
  }
});

test("each final eSewa failure status fails the payment", async () => {
  for (const status of ["CANCELED", "NOT_FOUND", "FULL_REFUND"]) {
    const db = createFakeShop({ p1: 5 });

    await settle(db, status);

    assert.equal(db.state.payment.status, "Failed", status);
    assert.deepEqual(db.state.stock, { p1: 5 }, status);
  }
});
