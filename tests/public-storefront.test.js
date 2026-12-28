import test from "node:test";
import assert from "node:assert/strict";
import { handlePublicStorefront } from "../payments/public-storefront.js";

const productId = "11111111-1111-4111-8111-111111111111";
const baseProduct = {
  id: productId, business_id: "22222222-2222-4222-8222-222222222222",
  workspace_id: "33333333-3333-4333-8333-333333333333",
  name: "Dijital içerik planı", description: "Test ürün açıklaması",
  price_minor: "149000", currency: "TRY", product_status: "published",
  business_name: "JARVIS", business_status: "research", legal_status: "unregistered",
};

function response() {
  return { headers: {}, writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } };
}

test("public product page never exposes checkout while business is not legally ready", async () => {
  const res = response();
  const handled = await handlePublicStorefront({
    req: { method: "GET" }, res, url: new URL(`https://jarvis.test/store/${productId}`),
    pool: { query: async () => ({ rows: [baseProduct] }) }, send: () => { throw new Error("unexpected JSON response"); },
    paymentProviders: { get: () => null }, rateLimit: () => true, sameOrigin: () => true,
    env: { MANUAL_TRANSFER_BANK_NAME: "Bank", MANUAL_TRANSFER_ACCOUNT_NAME: "Owner", MANUAL_TRANSFER_IBAN: "TR330006100519786457841326" },
  });
  assert.notEqual(handled, false);
  assert.equal(res.status, 200);
  assert.match(res.body, /Satın alma şu anda kapalı/);
  assert.doesNotMatch(res.body, /Havale talimatı oluştur|Güvenli ödeme sayfasına geç/);
});

test("public checkout rejects cross-origin requests before reading form or touching the database", async () => {
  const res = response();
  const handled = await handlePublicStorefront({
    req: { method: "POST" }, res, url: new URL(`https://jarvis.test/store/${productId}/checkout`),
    pool: { query: () => { throw new Error("database must not be queried"); } },
    send: (_res, status, payload) => { res.status = status; res.payload = payload; return true; },
    paymentProviders: { get: () => null }, rateLimit: () => true, sameOrigin: () => false,
    env: {},
  });
  assert.notEqual(handled, false);
  assert.equal(res.status, 403);
});

test("public checkout records a server-priced order and renders manual transfer instructions", async () => {
  const res = response();
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("INSERT INTO customers")) return { rows: [{ id: "44444444-4444-4444-8444-444444444444" }] };
      if (sql.includes("INSERT INTO orders")) return { rows: [{ id: "55555555-5555-4555-8555-555555555555", total_minor: "149000", currency: "TRY" }] };
      if (sql.includes("SELECT p.price_minor")) return { rows: [{ price_minor: "149000", currency: "TRY", status: "published", business_status: "selling", legal_status: "registered" }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    async query() { return { rows: [{ ...baseProduct, business_status: "selling", legal_status: "registered" }] }; },
    async connect() { return client; },
  };
  const paymentProviders = {
    get(id) {
      assert.equal(id, "manual_transfer");
      return { async handle(context) {
        context.send(context.res, 200, {
          ok: true, amountMinor: 149000, currency: "TRY", bankName: "Example Bank",
          accountName: "Example Account", iban: "TR330006100519786457841326",
          reference: "JARVIS-ABCDEF123456",
          instruction: "Banka hareketi doğrulanana kadar ödeme beklemede kalır.",
        });
        return true;
      } };
    },
  };
  const body = new URLSearchParams({
    provider: "manual_transfer", name: "Test Buyer", email: "buyer@example.com",
    quantity: "1", privacyAccepted: "on", termsAccepted: "on",
  }).toString();
  const handled = await handlePublicStorefront({
    req: {
      method: "POST", headers: { origin: "https://jarvis.test", host: "jarvis.test" },
      socket: { remoteAddress: "203.0.113.10" },
      async *[Symbol.asyncIterator]() { yield body; },
    },
    res, url: new URL(`https://jarvis.test/store/${productId}/checkout`), pool,
    send: () => { throw new Error("unexpected JSON response"); },
    paymentProviders, rateLimit: () => true, sameOrigin: () => true,
    env: {
      PUBLIC_PRIVACY_NOTICE_URL: "https://jarvis.test/privacy", PUBLIC_PRIVACY_NOTICE_VERSION: "2026-01",
      PUBLIC_TERMS_URL: "https://jarvis.test/terms", PUBLIC_TERMS_VERSION: "2026-01",
      PUBLIC_REFUND_POLICY_URL: "https://jarvis.test/refunds",
      MANUAL_TRANSFER_BANK_NAME: "Example Bank", MANUAL_TRANSFER_ACCOUNT_NAME: "Example Account",
      MANUAL_TRANSFER_IBAN: "TR330006100519786457841326",
    },
  });
  assert.notEqual(handled, false);
  assert.equal(res.status, 200);
  assert.match(res.body, /JARVIS-ABCDEF123456/);
  assert.match(res.body, /1\.490,00/);
  const orderInsert = calls.find(call => call.sql.includes("INSERT INTO orders"));
  assert.ok(orderInsert);
  assert.equal(orderInsert.params[3], 1);
  assert.equal(orderInsert.params[4], 149000);
  assert.equal(orderInsert.params[5], "TRY");
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO customers")));
  assert.ok(calls.some(call => call.sql.includes("public_order.created")));
});

test("customer can check a pending order using its unguessable order ID", async () => {
  const res = response();
  const handled = await handlePublicStorefront({
    req: { method: "GET" },
    res,
    url: new URL("https://jarvis.test/order/55555555-5555-4555-8555-555555555555"),
    pool: { query: async () => ({ rows: [{
      id: "55555555-5555-4555-8555-555555555555", status: "pending",
      total_minor: "149000", currency: "TRY", quantity: 1,
      product_name: "Dijital içerik planı", business_name: "JARVIS",
    }] }) },
    send: () => { throw new Error("unexpected JSON response"); },
    paymentProviders: { get: () => null }, rateLimit: () => true, sameOrigin: () => true, env: {},
  });
  assert.notEqual(handled, false);
  assert.equal(res.status, 200);
  assert.match(res.body, /Ödeme bekleniyor/);
  assert.match(res.body, /55555555-5555-4555-8555-555555555555/);
});
