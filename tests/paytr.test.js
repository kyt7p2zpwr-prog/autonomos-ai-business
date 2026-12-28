import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handlePaytrPayments, createPaytrTokenSignature, verifyPaytrCallbackHash } from "../payments/paytr.js";

test("PayTR token signature follows the provider HMAC-SHA256 format", () => {
  const args = { merchantId: "12345", userIp: "203.0.113.10", merchantOid: "JARVISABC123", email: "buyer@example.com", paymentAmount: "149000", userBasket: "W10=", noInstallment: "1", maxInstallment: "0", currency: "TL", testMode: "1", merchantKey: "merchant-key", merchantSalt: "merchant-salt" };
  const signature = createPaytrTokenSignature(args);
  const source = args.merchantId + args.userIp + args.merchantOid + args.email + args.paymentAmount + args.userBasket + args.noInstallment + args.maxInstallment + args.currency + args.testMode + args.merchantSalt;
  const expected = createHmac("sha256", args.merchantKey).update(source).digest("base64");
  assert.equal(signature, expected);
});

test("PayTR callback signature verifies the exact signed fields and rejects tampering", () => {
  const merchantKey = "merchant-key"; const merchantSalt = "merchant-salt";
  const merchantOid = "JARVISABC123"; const status = "success"; const totalAmount = "149000";
  const hash = createHmac("sha256", merchantKey).update(merchantOid + merchantSalt + status + totalAmount).digest("base64");
  assert.equal(verifyPaytrCallbackHash({ merchantOid, merchantSalt, status, totalAmount, receivedHash: hash, merchantKey }), true);
  assert.equal(verifyPaytrCallbackHash({ merchantOid, merchantSalt, status, totalAmount: "149001", receivedHash: hash, merchantKey }), false);
});

test("PayTR checkout stays disabled until merchant credentials and HTTPS return URLs exist", async () => {
  const res = {};
  const handled = await handlePaytrPayments({ req: { method: "POST" }, res, url: new URL("https://jarvis.test/api/real/payments/paytr/checkout"), pool: {}, send: (response, status, payload) => { response.status = status; response.payload = payload; return true; }, body: async () => ({ orderId: "00000000-0000-4000-8000-000000000001" }), env: {} });
  assert.equal(handled, true); assert.equal(res.status, 503); assert.match(res.payload.error, /PayTR henüz yapılandırılmadı/);
});

test("PayTR signed success callback marks the matching order paid and records revenue once", async () => {
  const merchantKey = "merchant-key";
  const merchantSalt = "merchant-salt";
  const merchantOid = "JARVISABC123";
  const status = "success";
  const totalAmount = "149000";
  const hash = createHmac("sha256", merchantKey).update(merchantOid + merchantSalt + status + totalAmount).digest("base64");
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT status FROM orders")) return { rows: [{ status: "pending" }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{
        id: "00000000-0000-4000-8000-000000000001",
        business_id: "00000000-0000-4000-8000-000000000002",
        total_minor: "149000", currency: "TRY", status: "pending",
      }] };
      return { rows: [] };
    },
    async connect() { return client; },
  };
  const raw = new URLSearchParams({ merchant_oid: merchantOid, status, total_amount: totalAmount, hash }).toString();
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  const handled = await handlePaytrPayments({
    req: { method: "POST", async *[Symbol.asyncIterator]() { yield raw; } },
    res, url: new URL("https://jarvis.test/api/payments/paytr/callback"), pool,
    send: () => { throw new Error("callback uses plain-text response"); }, body: async () => ({}),
    env: {
      PAYTR_MERCHANT_ID: "12345", PAYTR_MERCHANT_KEY: merchantKey, PAYTR_MERCHANT_SALT: merchantSalt,
      PAYTR_OK_URL: "https://jarvis.test/order/ok", PAYTR_FAIL_URL: "https://jarvis.test/order/fail",
      PAYTR_CALLBACK_URL: "https://jarvis.test/api/payments/paytr/callback",
    },
  });
  assert.notEqual(handled, false);
  assert.equal(res.status, 200);
  assert.equal(res.body, "OK");
  assert.ok(calls.some(call => call.sql.includes("UPDATE orders SET status = 'paid'")));
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO ledger_entries")));
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO payment_events")));
});

test("PayTR callback with a valid signature but mismatched amount never marks an order paid", async () => {
  const merchantKey = "merchant-key";
  const merchantSalt = "merchant-salt";
  const merchantOid = "JARVISABC123";
  const status = "success";
  const totalAmount = "149001";
  const hash = createHmac("sha256", merchantKey).update(merchantOid + merchantSalt + status + totalAmount).digest("base64");
  const calls = [];
  const client = {
    async query(sql, params = []) { calls.push({ sql, params }); if (sql.includes("SELECT status FROM orders")) return { rows: [{ status: "pending" }] }; return { rows: [] }; },
    release() {},
  };
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{
        id: "00000000-0000-4000-8000-000000000001", business_id: "00000000-0000-4000-8000-000000000002",
        total_minor: "149000", currency: "TRY", status: "pending",
      }] };
      return { rows: [] };
    },
    async connect() { return client; },
  };
  const raw = new URLSearchParams({ merchant_oid: merchantOid, status, total_amount: totalAmount, hash }).toString();
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  await handlePaytrPayments({
    req: { method: "POST", async *[Symbol.asyncIterator]() { yield raw; } },
    res, url: new URL("https://jarvis.test/api/payments/paytr/callback"), pool,
    send: () => { throw new Error("callback uses plain-text response"); }, body: async () => ({}),
    env: {
      PAYTR_MERCHANT_ID: "12345", PAYTR_MERCHANT_KEY: merchantKey, PAYTR_MERCHANT_SALT: merchantSalt,
      PAYTR_OK_URL: "https://jarvis.test/order/ok", PAYTR_FAIL_URL: "https://jarvis.test/order/fail",
      PAYTR_CALLBACK_URL: "https://jarvis.test/api/payments/paytr/callback",
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body, "OK");
  assert.equal(calls.some(call => call.sql.includes("UPDATE orders SET status = 'paid'")), false);
  assert.equal(calls.some(call => call.sql.includes("INSERT INTO ledger_entries")), false);
});
