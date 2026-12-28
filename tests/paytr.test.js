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
