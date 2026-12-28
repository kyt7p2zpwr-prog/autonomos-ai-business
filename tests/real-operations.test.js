import test from "node:test";
import assert from "node:assert/strict";
import { handleRealOperations } from "../routes/real-operations.js";

function harness({ rows = [], queryError = null } = {}) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (queryError) throw queryError;
      if (sql.includes("FROM products p JOIN businesses")) return { rows };
      if (sql.includes("FROM products WHERE id")) return { rows };
      if (sql.includes("FROM businesses WHERE id")) return { rows: [{ workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] };
      if (sql.includes("UPDATE products SET status")) return { rows: [{ id: "123e4567-e89b-42d3-a456-426614174003", status: "published", public_url: "/store/123e4567-e89b-42d3-a456-426614174003" }] };
      if (sql.includes("INSERT INTO orders")) return { rows: [{ id: "order-1", total_minor: 2500, status: "pending" }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql, params) { calls.push({ sql, params }); return { rows: [{ id: "agent-1", role: "Research" }] }; },
    async connect() { return client; }
  };
  const sent = [];
  const send = (_res, status, data) => { sent.push({ status, data }); return true; };
  return { pool, calls, sent, send, client };
}

test("lists only agents for the requested business", async () => {
  const h = harness();
  await handleRealOperations({
    req: { method: "GET" }, res: {}, url: new URL("https://jarvis.test/api/real/agents?businessId=123e4567-e89b-42d3-a456-426614174000"),
    pool: h.pool, send: h.send, body: async () => ({})
  });
  assert.equal(h.sent[0].status, 200);
  assert.equal(h.sent[0].data.agents.length, 1);
  assert.match(h.calls[0].sql, /WHERE business_id = \$1/);
});

test("rejects customer storage without explicit consent", async () => {
  const h = harness();
  await handleRealOperations({
    req: { method: "POST" }, res: {}, url: new URL("https://jarvis.test/api/real/customers"),
    pool: h.pool, send: h.send, body: async () => ({ workspaceId: "123e4567-e89b-42d3-a456-426614174000", email: "person@example.com" })
  });
  assert.equal(h.sent[0].status, 400);
  assert.match(h.sent[0].data.error, /rıza/);
  assert.equal(h.calls.length, 0);
});

test("does not create an order for an unpublished product", async () => {
  const h = harness({ rows: [{ id: "product-1", business_id: "123e4567-e89b-42d3-a456-426614174000", price_minor: "2500", currency: "TRY", status: "draft", workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] });
  await handleRealOperations({
    req: { method: "POST" }, res: {}, url: new URL("https://jarvis.test/api/real/orders"),
    pool: h.pool, send: h.send, body: async () => ({ businessId: "123e4567-e89b-42d3-a456-426614174000", productId: "123e4567-e89b-42d3-a456-426614174002", quantity: 1 })
  });
  assert.equal(h.sent[0].status, 409);
  assert.equal(h.calls.some(c => c.sql.includes("INSERT INTO orders")), false);
});

test("creates a pending unpaid order using the server-side product price", async () => {
  const h = harness({ rows: [{ id: "product-1", business_id: "123e4567-e89b-42d3-a456-426614174000", price_minor: "2500", currency: "TRY", status: "published", workspace_id: "123e4567-e89b-42d3-a456-426614174001" }] });
  await handleRealOperations({
    req: { method: "POST" }, res: {}, url: new URL("https://jarvis.test/api/real/orders"),
    pool: h.pool, send: h.send, body: async () => ({ businessId: "123e4567-e89b-42d3-a456-426614174000", productId: "123e4567-e89b-42d3-a456-426614174002", quantity: 2 })
  });
  assert.equal(h.sent[0].status, 201);
  assert.equal(h.sent[0].data.payment.status, "not_started");
  const insert = h.calls.find(c => c.sql.includes("INSERT INTO orders"));
  assert.equal(insert.params[4], 5000);
});

test("requires consent evidence fields, not only a boolean flag", async () => {
  const h = harness();
  await handleRealOperations({
    req: { method: "POST" }, res: {}, url: new URL("https://jarvis.test/api/real/customers"),
    pool: h.pool, send: h.send, body: async () => ({
      workspaceId: "123e4567-e89b-42d3-a456-426614174000",
      email: "person@example.com", consent: true
    })
  });
  assert.equal(h.sent[0].status, 400);
  assert.match(h.sent[0].data.error, /rıza kaynağı/);
  assert.equal(h.calls.length, 0);
});

test("requires explicit confirmation before publishing a product", async () => {
  const h = harness();
  await handleRealOperations({
    req: { method: "POST" }, res: {},
    url: new URL("https://jarvis.test/api/real/products/123e4567-e89b-42d3-a456-426614174003/publish"),
    pool: h.pool, send: h.send, body: async () => ({ businessId: "123e4567-e89b-42d3-a456-426614174000" })
  });
  assert.equal(h.sent[0].status, 400);
  assert.equal(h.calls.some(c => c.sql.includes("UPDATE products SET status")), false);
});

test("publishes a complete product only after explicit confirmation and audits it", async () => {
  const h = harness({ rows: [{
    id: "123e4567-e89b-42d3-a456-426614174003",
    business_id: "123e4567-e89b-42d3-a456-426614174000",
    name: "Test product", description: "A complete product description with enough detail.",
    price_minor: "2500", status: "draft"
  }] });
  await handleRealOperations({
    req: { method: "POST" }, res: {},
    url: new URL("https://jarvis.test/api/real/products/123e4567-e89b-42d3-a456-426614174003/publish"),
    pool: h.pool, send: h.send, body: async () => ({
      businessId: "123e4567-e89b-42d3-a456-426614174000", confirmPublish: true
    })
  });
  assert.equal(h.sent[0].status, 200);
  assert.equal(h.sent[0].data.product.status, "published");
  assert.equal(h.sent[0].data.checkout.available, false);
  assert.equal(h.calls.some(c => c.sql.includes("INSERT INTO audit_events")), true);
});

test("fulfillment requires explicit delivery evidence before any database mutation", async () => {
  const h = harness();
  await handleRealOperations({
    req: { method: "POST" }, res: {},
    url: new URL("https://jarvis.test/api/real/orders/123e4567-e89b-42d3-a456-426614174003/fulfill"),
    pool: h.pool, send: h.send,
    body: async () => ({ confirmDelivered: false, deliveryReference: "" }),
  });
  assert.equal(h.sent[0].status, 400);
  assert.equal(h.calls.length, 0);
});

test("fulfillment only marks a paid order fulfilled and writes an audit event", async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("SELECT o.id, o.business_id, o.status")) return { rows: [{
        id: "123e4567-e89b-42d3-a456-426614174003",
        business_id: "123e4567-e89b-42d3-a456-426614174000",
        status: "paid",
        workspace_id: "123e4567-e89b-42d3-a456-426614174001",
      }] };
      if (sql.includes("UPDATE orders SET status = 'fulfilled'")) return { rows: [{ id: params[0], status: "fulfilled" }] };
      return { rows: [] };
    },
    release() {},
  };
  const sent = [];
  await handleRealOperations({
    req: { method: "POST" }, res: {},
    url: new URL("https://jarvis.test/api/real/orders/123e4567-e89b-42d3-a456-426614174003/fulfill"),
    pool: { connect: async () => client },
    send: (_res, status, data) => { sent.push({ status, data }); return true; },
    body: async () => ({ confirmDelivered: true, deliveryReference: "Teslimat e-postası gönderildi." }),
  });
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].data.order.status, "fulfilled");
  assert.ok(calls.some(call => call.sql.includes("UPDATE orders SET status = 'fulfilled'")));
  assert.ok(calls.some(call => call.sql.includes("order.fulfilled")));
});
