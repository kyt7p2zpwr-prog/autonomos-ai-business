import test from "node:test";
import assert from "node:assert/strict";
import { createPaymentProviderRegistry } from "../payments/provider-registry.js";

test("payment registry dispatches a provider without coupling routes to its implementation", async () => {
  const calls = [];
  const registry = createPaymentProviderRegistry([{ id: "samplepay", handle: async context => { calls.push(context.url.pathname); return "handled"; } }]);
  const result = await registry.dispatch({ url: new URL("https://jarvis.test/api/real/payments/samplepay/checkout"), res: {}, send: () => { throw new Error("unexpected response"); } });
  assert.equal(result, "handled");
  assert.deepEqual(calls, ["/api/real/payments/samplepay/checkout"]);
});

test("unknown payment provider fails closed with an explicit unavailable response", async () => {
  const registry = createPaymentProviderRegistry(); const response = {};
  const result = await registry.dispatch({ url: new URL("https://jarvis.test/api/payments/unknownpay/callback"), res: response, send: (res, status, payload) => { res.status = status; res.payload = payload; return true; } });
  assert.equal(result, true); assert.equal(response.status, 501); assert.equal(response.payload.provider, "unknownpay");
});

test("payment registry ignores routes outside the payment contract", async () => {
  const registry = createPaymentProviderRegistry();
  const result = await registry.dispatch({ url: new URL("https://jarvis.test/api/health"), res: {}, send: () => { throw new Error("unexpected response"); } });
  assert.equal(result, false);
});

test("payment registry rejects duplicate or malformed adapters", () => {
  const registry = createPaymentProviderRegistry([{ id: "samplepay", handle: () => false }]);
  assert.throws(() => registry.register({ id: "samplepay", handle: () => false }), /already registered/);
  assert.throws(() => registry.register({ id: "bad id", handle: () => false }), /valid id/);
  assert.throws(() => registry.register({ id: "missinghandler" }), /implement handle/);
});
