import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildIyziAuthorization, initializeIyziCheckout, completeIyziCheckout } from "../payments/iyzico-checkout.js";

const env = {
  PUBLIC_CHECKOUT_ENABLED: "true",
  IYZICO_CHECKOUT_ENABLED: "true",
  IYZICO_API_KEY: "sandbox-api-key",
  IYZICO_SECRET_KEY: "sandbox-secret-key",
  IYZICO_BASE_URL: "https://sandbox-api.iyzipay.com",
  PUBLIC_BASE_URL: "https://jarvis.example"
};
const orderId = "123e4567-e89b-42d3-a456-426614174001";
const buyerInput = {
  buyer: {
    name: "Test", surname: "Buyer", identityNumber: "11111111111",
    email: "buyer@example.com", gsmNumber: "+90 555-111-2233"
  },
  billingAddress: { address: "Test Mah. Test Sok. No: 1", city: "Istanbul", country: "Turkey" }
};

test("builds iyzico IYZWSv2 authorization from the exact URI path and body", () => {
  const body = JSON.stringify({ locale: "tr" });
  const randomKey = "1722246017090123456789";
  const signature = createHmac("sha256", "secret").update(randomKey + "/payment/bin/check" + body).digest("hex");
  const expected = "IYZWSv2 " + Buffer.from(`apiKey:key&randomKey:${randomKey}&signature:${signature}`).toString("base64");
  assert.deepEqual(buildIyziAuthorization({
    apiKey: "key", secretKey: "secret", uriPath: "/payment/bin/check", bodyString: body, randomKey
  }), { authorization: expected, randomKey });
});

test("Checkout Form initialize uses server-side order amount and virtual service item", async () => {
  const calls = [];
  const pool = { async query(sql, params) {
    calls.push({ sql, params });
    if (sql.includes("FROM orders o JOIN products")) return { rows: [{
      id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
      product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "3 kısa video",
      product_status: "published", business_status: "selling"
    }] };
    if (sql.includes("INSERT INTO iyzico_checkout_sessions")) return { rows: [{ id: "session-1" }] };
    return { rows: [] };
  }};
  let request;
  const fetchImpl = async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({
      status: "success", token: "iyzi-token-12345678",
      paymentPageUrl: "https://sandbox-cpp.iyzipay.com?token=iyzi-token-12345678&lang=tr"
    }) };
  };
  const result = await initializeIyziCheckout({ pool, orderId, input: buyerInput, ip: "203.0.113.10", env, fetchImpl });
  assert.equal(result.status, 201);
  assert.equal(result.body.paymentPageUrl, "https://sandbox-cpp.iyzipay.com?token=iyzi-token-12345678&lang=tr");
  const payload = JSON.parse(request.options.body);
  assert.equal(payload.price, "990.00");
  assert.equal(payload.paidPrice, "990.00");
  assert.equal(payload.basketId, orderId);
  assert.equal(payload.basketItems[0].itemType, "VIRTUAL");
  assert.equal(payload.buyer.identityNumber, "11111111111");
  assert.equal(payload.buyer.gsmNumber, "+905551112233");
  assert.equal(calls.some(call => call.sql.includes("INSERT INTO iyzico_checkout_sessions")), true);
  assert.equal(calls.some(call => call.sql.includes("INSERT INTO customers")), false);
  assert.match(request.options.headers.Authorization, /^IYZWSv2 /);
});

test("reuses an existing active hosted-payment session instead of initializing a second charge", async () => {
  const calls = [];
  const paymentPageUrl = "https://sandbox-cpp.iyzipay.com?token=existing-token-12345678";
  const pool = { async query(sql, params) {
    calls.push(sql);
    if (sql.includes("FROM orders o JOIN products")) return { rows: [{
      id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
      product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test",
      product_status: "published", business_status: "selling"
    }] };
    if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
      payment_page_url: paymentPageUrl, expires_at: new Date(Date.now() + 600000).toISOString()
    }] };
    return { rows: [] };
  }};
  const result = await initializeIyziCheckout({
    pool, orderId, input: buyerInput, ip: "203.0.113.10", env,
    fetchImpl: async () => { throw new Error("iyzico must not be called for an active session"); }
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.paymentPageUrl, paymentPageUrl);
  assert.equal(result.body.reused, true);
  assert.equal(calls.some(sql => sql.includes("INSERT INTO iyzico_checkout_sessions")), false);
});

test("blocks a new checkout after local expiry until the previous provider session is resolved", async () => {
  const calls = [];
  const pool = { async query(sql) {
    calls.push(sql);
    if (sql.includes("FROM orders o JOIN products")) return { rows: [{
      id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
      product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test",
      product_status: "published", business_status: "selling"
    }] };
    if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
      payment_page_url: "https://sandbox-cpp.iyzipay.com?token=expired-token-12345678",
      status: "initialized", expires_at: new Date(Date.now() - 60000).toISOString()
    }] };
    return { rows: [] };
  }};
  const result = await initializeIyziCheckout({
    pool, orderId, input: buyerInput, ip: "203.0.113.10", env,
    fetchImpl: async () => { throw new Error("must not create another provider payment session"); }
  });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /iyzico tarafından henüz doğrulanamadı/);
  assert.equal(calls.some(sql => sql.includes("INSERT INTO iyzico_checkout_sessions")), false);
});

test("reconciles an expired checkout with iyzico and safely opens a fresh session after confirmed failure", async () => {
  const calls = [];
  let sessionStatus = "initialized";
  let initCount = 0;
  const pool = {
    async query(sql, params) {
      calls.push(sql);
      if (sql.includes("FROM orders o JOIN products")) return { rows: [{
        id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
        product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test",
        product_status: "published", business_status: "selling"
      }] };
      if (sql.includes("FROM iyzico_checkout_sessions") && sql.includes("WHERE order_id")) {
        return { rows: sessionStatus === "initialized" ? [{
          token: "expired-token-12345678", payment_page_url: "https://sandbox-cpp.iyzipay.com?token=expired-token-12345678",
          status: "initialized", expires_at: new Date(Date.now() - 60000).toISOString()
        }] : [] };
      }
      if (sql.includes("FROM iyzico_checkout_sessions") && sql.includes("WHERE s.token")) {
        return { rows: [{
          order_id: orderId, session_status: sessionStatus, business_id: "123e4567-e89b-42d3-a456-426614174000",
          total_minor: "99000", currency: "TRY", order_status: "pending"
        }] };
      }
      if (sql.includes("UPDATE iyzico_checkout_sessions SET status = $2")) {
        sessionStatus = params[1];
      }
      if (sql.includes("INSERT INTO iyzico_checkout_sessions")) return { rows: [{ id: "fresh-session" }] };
      return { rows: [] };
    }
  };
  const fetchImpl = async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.token) return { ok: true, json: async () => ({
      status: "success", paymentStatus: "FAILURE", fraudStatus: -1,
      basketId: orderId, currency: "TRY", price: 990, paidPrice: 990
    }) };
    initCount += 1;
    return { ok: true, json: async () => ({
      status: "success", token: "fresh-token-12345678",
      paymentPageUrl: "https://sandbox-cpp.iyzipay.com?token=fresh-token-12345678"
    }) };
  };
  const result = await initializeIyziCheckout({ pool, orderId, input: buyerInput, ip: "203.0.113.10", env, fetchImpl });
  assert.equal(result.status, 201);
  assert.equal(initCount, 1);
  assert.equal(sessionStatus, "failed");
});

test("blocks a second checkout while the first payment is under provider fraud review", async () => {
  const pool = { async query(sql) {
    if (sql.includes("FROM orders o JOIN products")) return { rows: [{
      id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
      product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test",
      product_status: "published", business_status: "selling"
    }] };
    if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
      payment_page_url: null, status: "review", expires_at: new Date(Date.now() + 600000).toISOString()
    }] };
    return { rows: [] };
  }};
  const result = await initializeIyziCheckout({
    pool, orderId, input: buyerInput, ip: "203.0.113.10", env,
    fetchImpl: async () => { throw new Error("iyzico must not be called during fraud review"); }
  });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /güvenlik incelemesi/);
});

test("Checkout Form accepts iyzico Common Payment Page hosts and rejects untrusted redirects", async () => {
  for (const paymentPageUrl of [
    "https://sandbox-cpp.iyzipay.com?token=iyzi-token-12345678",
    "https://cpp.iyzipay.com?token=iyzi-token-12345678",
    "https://sandbox-api.iyzipay.com/checkoutform/abc"
  ]) {
    const pool = { async query(sql) {
      if (sql.includes("FROM orders o JOIN products")) return { rows: [{
        id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
        product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test",
        product_status: "published", business_status: "selling"
      }] };
      if (sql.includes("INSERT INTO iyzico_checkout_sessions")) return { rows: [{ id: "session-1" }] };
      return { rows: [] };
    }};
    const result = await initializeIyziCheckout({ pool, orderId, input: buyerInput, ip: "203.0.113.10", env,
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: "success", token: "iyzi-token-12345678", paymentPageUrl }) }) });
    assert.equal(result.status, 201);
  }
  const result = await initializeIyziCheckout({
    pool: { query: async sql => sql.includes("FROM orders o JOIN products") ? { rows: [{
      id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
      product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test",
      product_status: "published", business_status: "selling"
    }] } : { rows: [] } },
    orderId, input: buyerInput, ip: "203.0.113.10", env,
    fetchImpl: async () => ({ ok: true, json: async () => ({ status: "success", token: "iyzi-token-12345678", paymentPageUrl: "https://sandbox-cpp.iyzipay.com.attacker.example/pay" }) })
  });
  assert.equal(result.status, 502);
});

test("Checkout Form refuses payment when the product or business is no longer selling", async () => {
  for (const statuses of [
    { product_status: "draft", business_status: "selling" },
    { product_status: "published", business_status: "research" }
  ]) {
    const result = await initializeIyziCheckout({
      pool: { query: async () => ({ rows: [{
        id: orderId, total_minor: "99000", currency: "TRY", status: "pending",
        product_id: "123e4567-e89b-42d3-a456-426614174002", product_name: "Test product",
        ...statuses
      }] }) },
      orderId, input: buyerInput, ip: "203.0.113.10", env,
      fetchImpl: async () => { throw new Error("iyzico must not be called"); }
    });
    assert.equal(result.status, 409);
  }
});

test("Checkout Form rejects missing or malformed client IP before contacting iyzico", async () => {
  for (const ip of [undefined, "", "127.0.0.1-not-an-ip", "spoofed, 203.0.113.10"]) {
    const result = await initializeIyziCheckout({
      pool: { query: async () => { throw new Error("database must not be queried"); } },
      orderId, input: buyerInput, ip, env,
      fetchImpl: async () => { throw new Error("iyzico must not be contacted"); }
    });
    assert.equal(result.status, 400);
    assert.match(result.body.error, /IP adresi/);
  }
});

test("Checkout Form stays disabled unless explicitly enabled", async () => {
  const result = await initializeIyziCheckout({
    pool: { query: async () => { throw new Error("database must not be queried"); } },
    orderId, input: buyerInput, env: { ...env, IYZICO_CHECKOUT_ENABLED: "false" }
  });
  assert.equal(result.status, 503);
});

test("Checkout Form refuses to initialize with missing required buyer data", async () => {
  const result = await initializeIyziCheckout({
    pool: { query: async () => { throw new Error("database must not be queried"); } },
    orderId, input: { buyer: {}, billingAddress: {} }, env
  });
  assert.equal(result.status, 400);
});

test("retrieves the result from iyzico and records a confirmed payment exactly once", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
        order_id: orderId, session_status: "initialized", business_id: "123e4567-e89b-42d3-a456-426614174000",
        total_minor: "99000", currency: "TRY", order_status: "pending"
      }] };
      return { rows: [] };
    },
    async connect() {
      return { async query(sql, params) {
        calls.push({ sql, params });
        if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{
          id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000",
          total_minor: "99000", currency: "TRY", status: "pending"
        }] };
        if (sql.includes("INSERT INTO payment_events")) return { rows: [{ id: "payment-event" }] };
        if (sql.includes("UPDATE orders SET status = 'paid'")) return { rows: [{ id: orderId }] };
        return { rows: [] };
      }, release() {} };
    }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({
    status: "success", paymentStatus: "SUCCESS", fraudStatus: 1, paymentId: "pay-1001",
    basketId: orderId, currency: "TRY", price: 990, paidPrice: 990,
    iyziCommissionFee: 0.25, iyziCommissionRateAmount: 1.5
  }) });
  const result = await completeIyziCheckout({ pool, token: "iyzi-token-12345678", env, fetchImpl });
  assert.equal(result.status, 200);
  assert.equal(result.body.paid, true);
  assert.equal(calls.some(call => call.sql.includes("UPDATE orders SET status = 'paid'")), true);
  assert.equal(calls.some(call => call.sql.includes("'revenue'")), true);
  assert.equal(calls.some(call => call.sql.includes("'fee'")), true);
});

test("does not mark an iyzico payment paid while fraud review is pending", async () => {
  const calls = [];
  const pool = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
        order_id: orderId, session_status: "initialized", business_id: "123e4567-e89b-42d3-a456-426614174000",
        total_minor: "99000", currency: "TRY", order_status: "pending"
      }] };
      return { rows: [] };
    }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({
    status: "success", paymentStatus: "SUCCESS", fraudStatus: 0, paymentId: "pay-review",
    basketId: orderId, currency: "TRY", price: 990, paidPrice: 990
  }) });
  const result = await completeIyziCheckout({ pool, token: "iyzi-token-12345678", env, fetchImpl });
  assert.equal(result.status, 200);
  assert.equal(result.body.paid, false);
  assert.equal(result.body.pendingReview, true);
  assert.equal(calls.some(sql => sql.includes("UPDATE orders SET status = 'paid'")), false);
});


test("does not record revenue or report paid for a cancelled order", async () => {
  const calls = [];
  const pool = {
    async query(sql) {
      if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
        order_id: orderId, session_status: "initialized", business_id: "123e4567-e89b-42d3-a456-426614174000",
        total_minor: "99000", currency: "TRY", order_status: "cancelled"
      }] };
      return { rows: [] };
    },
    async connect() {
      return { async query(sql) {
        calls.push(sql);
        if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{
          id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000",
          total_minor: "99000", currency: "TRY", status: "cancelled"
        }] };
        return { rows: [] };
      }, release() {} };
    }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({
    status: "success", paymentStatus: "SUCCESS", fraudStatus: 1, paymentId: "pay-cancelled",
    basketId: orderId, currency: "TRY", price: 990, paidPrice: 990
  }) });
  const result = await completeIyziCheckout({ pool, token: "iyzi-token-12345678", env, fetchImpl });
  assert.equal(result.status, 409);
  assert.equal(result.body.paid, undefined);
  assert.equal(calls.some(sql => sql.includes("INSERT INTO payment_events")), false);
});

test("rejects an iyzico payment ID already attached to a different order", async () => {
  const otherOrderId = "123e4567-e89b-42d3-a456-426614174099";
  const calls = [];
  const pool = {
    async query(sql) {
      if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
        order_id: orderId, session_status: "initialized", business_id: "123e4567-e89b-42d3-a456-426614174000",
        total_minor: "99000", currency: "TRY", order_status: "pending"
      }] };
      return { rows: [] };
    },
    async connect() {
      return { async query(sql, params) {
        calls.push(sql);
        if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{
          id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000",
          total_minor: "99000", currency: "TRY", status: "pending"
        }] };
        if (sql.includes("INSERT INTO payment_events")) return { rows: [] };
        if (sql.includes("SELECT order_id, amount_minor, currency, verified")) return { rows: [{
          order_id: otherOrderId, amount_minor: 99000, currency: "TRY", verified: true
        }] };
        return { rows: [] };
      }, release() {} };
    }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({
    status: "success", paymentStatus: "SUCCESS", fraudStatus: 1, paymentId: "pay-already-used",
    basketId: orderId, currency: "TRY", price: 990, paidPrice: 990
  }) });
  const result = await completeIyziCheckout({ pool, token: "iyzi-token-12345678", env, fetchImpl });
  assert.equal(result.status, 409);
  assert.equal(result.body.paid, undefined);
  assert.equal(calls.some(sql => sql.includes("UPDATE orders SET status = 'paid'")), false);
});


test("verifies provider callbacks even when the local checkout-session expiry has passed", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM iyzico_checkout_sessions")) return { rows: [{
        order_id: orderId, session_status: "initialized",
        business_id: "123e4567-e89b-42d3-a456-426614174000",
        total_minor: "99000", currency: "TRY", order_status: "pending",
        expires_at: new Date(Date.now() - 60000).toISOString()
      }] };
      return { rows: [] };
    }
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({
    status: "success", paymentStatus: "FAILURE", fraudStatus: -1,
    basketId: orderId, currency: "TRY", price: 990, paidPrice: 990
  }) });
  const result = await completeIyziCheckout({ pool, token: "iyzi-token-12345678", env, fetchImpl });
  assert.equal(result.status, 200);
  assert.equal(result.body.paid, false);
  assert.equal(calls[0].sql.includes("expires_at > now()"), false);
  assert.equal(calls.some(call => call.sql.includes("SET status = $2")), true);
});
