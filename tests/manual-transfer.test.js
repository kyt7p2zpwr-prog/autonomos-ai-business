import test from "node:test";
import assert from "node:assert/strict";
import { handleManualTransfer } from "../payments/manual-transfer.js";

test("manual transfer remains disabled until real bank details are configured", async () => {
  const res = {};
  const handled = await handleManualTransfer({
    req: { method: "POST" }, res,
    url: new URL("https://jarvis.test/api/real/payments/manual_transfer/checkout"),
    pool: {}, send: (response, status, payload) => { response.status = status; response.payload = payload; return true; },
    body: async () => ({ orderId: "00000000-0000-4000-8000-000000000001" }), env: {},
  });
  assert.equal(handled, true); assert.equal(res.status, 503);
  assert.match(res.payload.error, /henüz yapılandırılmadı/i);
});

test("manual transfer ignores unrelated routes", async () => {
  const handled = await handleManualTransfer({ req: { method: "GET" }, res: {}, url: new URL("https://jarvis.test/api/health"), pool: {}, send: () => { throw new Error("unexpected response"); }, body: async () => ({}), env: {} });
  assert.equal(handled, false);
});

test("manual transfer rejects a bank account with an invalid IBAN checksum", async () => {
  const res = {};
  const handled = await handleManualTransfer({
    req: { method: "POST" }, res,
    url: new URL("https://jarvis.test/api/real/payments/manual_transfer/checkout"),
    pool: { query: () => { throw new Error("database must not be queried"); } },
    send: (response, status, payload) => { response.status = status; response.payload = payload; return true; },
    body: async () => ({ orderId: "00000000-0000-4000-8000-000000000001" }),
    env: {
      MANUAL_TRANSFER_BANK_NAME: "Example Bank",
      MANUAL_TRANSFER_ACCOUNT_NAME: "Example Account",
      MANUAL_TRANSFER_IBAN: "TR330006100519786457841327",
      MANUAL_TRANSFER_CURRENCY: "TRY",
    },
  });
  assert.equal(handled, true);
  assert.equal(res.status, 503);
  assert.match(res.payload.error, /henüz yapılandırılmadı/i);
});

test("manual transfer confirmation records payment and gross revenue only after explicit bank-statement confirmation", async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{
        id: "00000000-0000-4000-8000-000000000001",
        business_id: "00000000-0000-4000-8000-000000000002",
        total_minor: "149000", currency: "TRY", status: "pending",
        provider_order_id: "manual_transfer:JARVIS-ABCDEF123456",
      }] };
      return { rows: [] };
    },
    release() {},
  };
  const res = {};
  const handled = await handleManualTransfer({
    req: { method: "POST" }, res,
    url: new URL("https://jarvis.test/api/real/payments/manual_transfer/confirm"),
    pool: { connect: async () => client },
    send: (_res, status, payload) => { res.status = status; res.payload = payload; return true; },
    body: async () => ({
      orderId: "00000000-0000-4000-8000-000000000001",
      reference: "JARVIS-ABCDEF123456",
      confirmBankStatement: true,
    }),
    env: {},
  });
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.payload.status, "paid");
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO payment_events")));
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO ledger_entries")));
  assert.ok(calls.some(call => call.sql.includes("payment.manually_verified")));
});
