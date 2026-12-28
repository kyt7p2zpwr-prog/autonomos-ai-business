import test from "node:test";
import assert from "node:assert/strict";
import { handleIyzicoPayments } from "../payments/iyzico-checkout.js";

function responseRecorder() {
  return {
    status: null,
    payload: null,
    send(res, status, payload) {
      res.status = status;
      res.payload = payload;
      return true;
    },
  };
}

test("iyzico checkout refuses to start without merchant credentials", async () => {
  const recorder = responseRecorder();
  const res = {};
  const handled = await handleIyzicoPayments({
    req: { method: "POST", headers: {}, socket: {} },
    res,
    url: new URL("https://internal.invalid/api/real/payments/iyzico/checkout"),
    pool: {},
    send: recorder.send,
    body: async () => ({ orderId: "00000000-0000-4000-8000-000000000001", buyer: {} }),
    env: {},
  });
  assert.equal(handled, true);
  assert.equal(res.status, 503);
  assert.match(res.payload.error, /iyzico henüz yapılandırılmadı/i);
});

test("iyzico checkout validates required buyer details before contacting provider", async () => {
  const recorder = responseRecorder();
  const res = {};
  const handled = await handleIyzicoPayments({
    req: { method: "POST", headers: {}, socket: {} },
    res,
    url: new URL("https://internal.invalid/api/real/payments/iyzico/checkout"),
    pool: {},
    send: recorder.send,
    body: async () => ({ orderId: "00000000-0000-4000-8000-000000000001", buyer: {} }),
    env: {
      IYZICO_API_KEY: "sandbox-test-key",
      IYZICO_SECRET_KEY: "sandbox-test-secret",
      IYZICO_CALLBACK_URL: "https://example.test/api/payments/iyzico/callback",
    },
  });
  assert.equal(handled, true);
  assert.equal(res.status, 400);
  assert.match(res.payload.error, /alıcı adı/i);
});

test("iyzico adapter leaves unrelated routes untouched", async () => {
  const handled = await handleIyzicoPayments({
    req: { method: "GET" },
    res: {},
    url: new URL("https://internal.invalid/api/health"),
    pool: {},
    send: () => { throw new Error("unexpected response"); },
    body: async () => ({}),
    env: {},
  });
  assert.equal(handled, false);
});
