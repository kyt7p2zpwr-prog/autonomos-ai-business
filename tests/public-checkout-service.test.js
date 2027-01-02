import test from "node:test";
import assert from "node:assert/strict";
import { createPublicCheckoutOrder, getPublicCheckoutCatalog } from "../payments/public-checkout-service.js";

const productId = "123e4567-e89b-42d3-a456-426614174002";
const idempotencyKey = "123e4567-e89b-42d3-a456-426614174009";
const product = {
  id: productId, business_id: "123e4567-e89b-42d3-a456-426614174000",
  name: "Digital service", price_minor: "99000", currency: "TRY",
  workspace_id: "123e4567-e89b-42d3-a456-426614174001"
};

test("public checkout catalog stays empty while disabled", async () => {
  const result = await getPublicCheckoutCatalog({ pool: { query: async () => { throw new Error("must not query"); } }, enabled: false });
  assert.deepEqual(result.body, { enabled: false, products: [] });
});

test("public catalog exposes only published products of selling businesses", async () => {
  let sql;
  const result = await getPublicCheckoutCatalog({
    enabled: true, privacyNoticeVersion: "2027-01",
    pool: { query: async statement => { sql = statement; return { rows: [product] }; } }
  });
  assert.equal(result.body.enabled, true);
  assert.equal(result.body.products[0].priceMinor, 99000);
  assert.match(sql, /p.status = 'published'/);
  assert.match(sql, /b.status = 'selling'/);
});

test("public order creation requires explicit acceptance of the current notice", async () => {
  const result = await createPublicCheckoutOrder({
    pool: { connect: async () => { throw new Error("must not connect"); } },
    productId, quantity: 1, termsAccepted: true,
    privacyNoticeVersion: "old", expectedPrivacyNoticeVersion: "current"
  });
  assert.equal(result.status, 400);
});

test("creates a pending order using the database price and writes an audit event", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT p.id, p.business_id")) return { rows: [product] };
      if (sql.includes("INSERT INTO orders")) return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174003", total_minor: "198000", currency: "TRY", status: "pending"
      }] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await createPublicCheckoutOrder({
    pool: { connect: async () => client }, productId, quantity: 2, idempotencyKey,
    termsAccepted: true, privacyNoticeVersion: "2027-01", expectedPrivacyNoticeVersion: "2027-01"
  });
  assert.equal(result.status, 201);
  assert.equal(result.body.order.total_minor, "198000");
  const insert = calls.find(call => call.sql.includes("INSERT INTO orders"));
  assert.equal(insert.params[3], 198000);
  assert.ok(calls.some(call => call.sql.includes("public_checkout.order_created")));
  assert.equal(calls[0].sql, "BEGIN");
  assert.equal(calls.at(-1).sql, "COMMIT");
});

test("refuses unpublished products or businesses not in selling status", async () => {
  const client = {
    async query(sql) {
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT id, product_id, quantity, total_minor")) return { rows: [] };
      if (sql.includes("SELECT p.id, p.business_id")) return { rows: [] };
      throw new Error("No order should be created");
    },
    release() {}
  };
  const result = await createPublicCheckoutOrder({
    pool: { connect: async () => client }, productId, quantity: 1, idempotencyKey,
    termsAccepted: true, privacyNoticeVersion: "2027-01", expectedPrivacyNoticeVersion: "2027-01"
  });
  assert.equal(result.status, 404);
});


test("reuses the existing order for a retried public checkout request", async () => {
  const priorOrder = {
    id: "123e4567-e89b-42d3-a456-426614174003", product_id: productId,
    quantity: 1, total_minor: "99000", currency: "TRY", status: "pending"
  };
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, product_id, quantity, total_minor")) return { rows: [priorOrder] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await createPublicCheckoutOrder({
    pool: { connect: async () => client }, productId, quantity: 1, idempotencyKey,
    termsAccepted: true, privacyNoticeVersion: "2027-01", expectedPrivacyNoticeVersion: "2027-01"
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.reused, true);
  assert.equal(result.body.order.id, priorOrder.id);
  assert.equal(calls.some(call => call.sql.includes("INSERT INTO orders")), false);
  assert.equal(calls.at(-1).sql, "COMMIT");
});

test("rejects reuse of an idempotency key for a different product or quantity", async () => {
  const client = {
    async query(sql) {
      if (sql.includes("SELECT id, product_id, quantity, total_minor")) return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174003", product_id: productId,
        quantity: 2, total_minor: "198000", currency: "TRY", status: "pending"
      }] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await createPublicCheckoutOrder({
    pool: { connect: async () => client }, productId, quantity: 1, idempotencyKey,
    termsAccepted: true, privacyNoticeVersion: "2027-01", expectedPrivacyNoticeVersion: "2027-01"
  });
  assert.equal(result.status, 409);
});
