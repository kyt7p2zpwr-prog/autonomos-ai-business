import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handleRealOperations } from "../routes/real-operations.js";

const businessId = "123e4567-e89b-42d3-a456-426614174000";
const notificationId = "123e4567-e89b-42d3-a456-426614174001";

function setup({ rows = [], unread = 2 } = {}) {
  const calls = [];
  const pool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("count(*)::int")) return { rows: [{ unread_count: unread }] };
      if (sql.includes("UPDATE owner_notifications")) return { rows: [{ id: notificationId, read_at: "2026-01-01T00:00:00Z" }], rowCount: 1 };
      return { rows };
    },
  };
  const sent = [];
  const send = (_res, status, data) => { sent.push({ status, data }); return true; };
  return { pool, calls, sent, send };
}

test("notification inbox returns only business-scoped notifications and unread count", async () => {
  const item = { id: notificationId, business_id: businessId, event_type: "payment.verified", title: "Ödeme doğrulandı" };
  const h = setup({ rows: [item], unread: 1 });
  await handleRealOperations({
    req: { method: "GET" }, res: {},
    url: new URL("https://jarvis.test/api/real/notifications?businessId=" + businessId),
    pool: h.pool, send: h.send, body: async () => ({}),
  });
  assert.equal(h.sent[0].status, 200);
  assert.equal(h.sent[0].data.notifications[0].event_type, "payment.verified");
  assert.equal(h.sent[0].data.unreadCount, 1);
  assert.match(h.calls[0].sql, /WHERE n\.business_id = \$1/);
  assert.deepEqual(h.calls[0].params, [businessId]);
});

test("notification inbox rejects malformed business IDs", async () => {
  const h = setup();
  await handleRealOperations({
    req: { method: "GET" }, res: {},
    url: new URL("https://jarvis.test/api/real/notifications?businessId=bad"),
    pool: h.pool, send: h.send, body: async () => ({}),
  });
  assert.equal(h.sent[0].status, 400);
  assert.equal(h.calls.length, 0);
});

test("notification read action is scoped to the selected business", async () => {
  const h = setup();
  await handleRealOperations({
    req: { method: "POST" }, res: {},
    url: new URL("https://jarvis.test/api/real/notifications/" + notificationId + "/read"),
    pool: h.pool, send: h.send, body: async () => ({ businessId }),
  });
  assert.equal(h.sent[0].status, 200);
  assert.match(h.calls[0].sql, /WHERE id = \$1 AND business_id = \$2/);
  assert.deepEqual(h.calls[0].params, [notificationId, businessId]);
});

test("mark-all-read only updates unread notifications for one business", async () => {
  const h = setup();
  await handleRealOperations({
    req: { method: "POST" }, res: {},
    url: new URL("https://jarvis.test/api/real/notifications/read-all"),
    pool: h.pool, send: h.send, body: async () => ({ businessId }),
  });
  assert.equal(h.sent[0].status, 200);
  assert.equal(h.sent[0].data.markedRead, 1);
  assert.match(h.calls[0].sql, /WHERE business_id = \$1 AND read_at IS NULL/);
});

test("database schema creates idempotent order, payment and fulfillment notifications", async () => {
  const schema = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS owner_notifications/);
  assert.match(schema, /UNIQUE \(business_id, order_id, event_type\)/);
  assert.match(schema, /AFTER INSERT ON orders/);
  assert.match(schema, /AFTER UPDATE OF status ON orders/);
  assert.match(schema, /NEW\.status = 'paid'/);
  assert.match(schema, /NEW\.status = 'fulfilled'/);
  assert.match(schema, /ON CONFLICT \(business_id, order_id, event_type\) DO NOTHING/);
});
