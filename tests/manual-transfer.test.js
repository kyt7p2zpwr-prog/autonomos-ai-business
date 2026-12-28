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
