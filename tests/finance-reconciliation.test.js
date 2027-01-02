import test from "node:test";
import assert from "node:assert/strict";
import { buildFinanceReconciliation } from "../finance/reconciliation.js";
import { handleRealOperations } from "../routes/real-operations.js";

const businessId = "123e4567-e89b-42d3-a456-426614174000";
const orderId = "123e4567-e89b-42d3-a456-426614174001";

test("reconciliation excludes unverified events and reports missing ledger coverage", () => {
  const report = buildFinanceReconciliation({
    orders: [{ id: orderId, total_minor: "12500", currency: "TRY", status: "paid" }],
    paymentEvents: [
      { order_id: orderId, event_type: "payment.succeeded", amount_minor: "12500", currency: "TRY", verified: true },
      { order_id: orderId, event_type: "payment.pending", amount_minor: "12500", currency: "TRY", verified: false }
    ],
    ledgerEntries: []
  });
  assert.equal(report.counts.verifiedFlaggedPaymentEvents, 1);
  assert.equal(report.counts.unverifiedPaymentEvents, 1);
  assert.deepEqual(report.verifiedPaymentTotalsByEventType, [
    { currency: "TRY", type: "payment.succeeded", amountMinor: "12500" }
  ]);
  assert.ok(report.discrepancies.some(item => item.type === "verified_payment_without_ledger_entry"));
  assert.match(report.verificationNote, /not proof of provider authenticity/i);
});

test("reconciliation detects payment amount and currency mismatches", () => {
  const report = buildFinanceReconciliation({
    orders: [{ id: orderId, total_minor: "12500", currency: "TRY", status: "paid" }],
    paymentEvents: [{ order_id: orderId, event_type: "payment.succeeded", amount_minor: "12000", currency: "USD", verified: true }],
    ledgerEntries: [{ order_id: orderId, entry_type: "revenue", amount_minor: "12000", currency: "USD" }]
  });
  assert.ok(report.discrepancies.some(item => item.type === "payment_amount_mismatch"));
  assert.ok(report.discrepancies.some(item => item.type === "payment_currency_mismatch"));
  assert.ok(report.discrepancies.some(item => item.type === "ledger_currency_mismatch"));
});

test("reconciliation flags paid orders without a verified payment event", () => {
  const report = buildFinanceReconciliation({
    orders: [{ id: orderId, total_minor: "1000", currency: "TRY", status: "fulfilled" }],
    paymentEvents: [{ order_id: orderId, event_type: "payment.pending", amount_minor: "1000", currency: "TRY", verified: false }],
    ledgerEntries: []
  });
  assert.ok(report.discrepancies.some(item => item.type === "paid_order_without_verified_payment_event"));
});

test("finance reconciliation endpoint is read-only and scoped to one business", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM orders WHERE")) return { rows: [{ id: orderId, total_minor: "2500", currency: "TRY", status: "pending" }] };
      if (sql.includes("FROM payment_events")) return { rows: [] };
      if (sql.includes("FROM ledger_entries")) return { rows: [] };
      throw new Error("Unexpected query");
    }
  };
  const sent = [];
  const send = (_res, status, data) => { sent.push({ status, data }); };
  await handleRealOperations({
    req: { method: "GET" }, res: {},
    url: new URL(`https://jarvis.test/api/real/finance/reconciliation?businessId=${businessId}`),
    pool, send, body: async () => ({})
  });
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].data.reconciliation.counts.orders, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.params[0] === businessId));
  assert.ok(calls.every(call => !/^\\s*(INSERT|UPDATE|DELETE)/i.test(call.sql)));
});

test("finance reconciliation rejects malformed business identifiers", async () => {
  const sent = [];
  await handleRealOperations({
    req: { method: "GET" }, res: {},
    url: new URL("https://jarvis.test/api/real/finance/reconciliation?businessId=invalid"),
    pool: { query: async () => { throw new Error("must not query"); } },
    send: (_res, status, data) => sent.push({ status, data }),
    body: async () => ({})
  });
  assert.equal(sent[0].status, 400);
});

test("net proceeds subtract recorded refunds, fees, expenses and taxes using integer minor units", () => {
  const report = buildFinanceReconciliation({
    orders: [],
    paymentEvents: [],
    ledgerEntries: [
      { entry_type: "revenue", amount_minor: "100000", currency: "TRY" },
      { entry_type: "refund", amount_minor: "10000", currency: "TRY" },
      { entry_type: "fee", amount_minor: "2500", currency: "TRY" },
      { entry_type: "expense", amount_minor: "5000", currency: "TRY" },
      { entry_type: "tax", amount_minor: "7500", currency: "TRY" },
      { entry_type: "adjustment", amount_minor: "1000", currency: "TRY" }
    ]
  });
  assert.deepEqual(report.ledgerNetTotalsByCurrency, [{
    currency: "TRY",
    grossRevenueMinor: "100000",
    refundsMinor: "10000",
    feesMinor: "2500",
    expensesMinor: "5000",
    taxesMinor: "7500",
    adjustmentsExcludedMinor: "1000",
    netAfterRecordedRefundsFeesExpensesAndTaxesMinor: "75000"
  }]);
});

test("reconciliation requires gross revenue ledger to match verified captures", () => {
  const base = {
    orders: [{ id: orderId, total_minor: "10000", currency: "TRY", status: "paid" }],
    paymentEvents: [{ order_id: orderId, event_type: "payment.succeeded", amount_minor: "10000", currency: "TRY", verified: true }]
  };
  const onlyFee = buildFinanceReconciliation({
    ...base,
    ledgerEntries: [{ order_id: orderId, entry_type: "fee", amount_minor: "300", currency: "TRY" }]
  });
  assert.ok(onlyFee.discrepancies.some(item => item.type === "verified_payment_without_revenue_ledger_entry"));
  const wrongGross = buildFinanceReconciliation({
    ...base,
    ledgerEntries: [{ order_id: orderId, entry_type: "revenue", amount_minor: "9700", currency: "TRY" }]
  });
  assert.ok(wrongGross.discrepancies.some(item => item.type === "revenue_ledger_amount_mismatch"));
  const correct = buildFinanceReconciliation({
    ...base,
    ledgerEntries: [
      { order_id: orderId, entry_type: "revenue", amount_minor: "10000", currency: "TRY" },
      { order_id: orderId, entry_type: "fee", amount_minor: "300", currency: "TRY" }
    ]
  });
  assert.equal(correct.discrepancies.some(item => item.type === "revenue_ledger_amount_mismatch"), false);
  assert.equal(correct.discrepancies.some(item => item.type === "verified_payment_without_revenue_ledger_entry"), false);
});

test("reconciliation compares order totals only with successful capture events, not fees or refunds", () => {
  const report = buildFinanceReconciliation({
    orders: [{ id: orderId, total_minor: "10000", currency: "TRY", status: "paid" }],
    paymentEvents: [
      { order_id: orderId, event_type: "payment.succeeded", amount_minor: "10000", currency: "TRY", verified: true },
      { order_id: orderId, event_type: "payment.fee", amount_minor: "300", currency: "TRY", verified: true },
      { order_id: orderId, event_type: "payment.partially_refunded", amount_minor: "500", currency: "TRY", verified: true }
    ],
    ledgerEntries: [{ order_id: orderId, entry_type: "revenue", amount_minor: "10000", currency: "TRY" }]
  });
  assert.equal(report.discrepancies.some(item => item.type === "payment_amount_mismatch"), false);
  assert.equal(report.discrepancies.some(item => item.type === "paid_order_without_verified_payment_event"), false);
});
