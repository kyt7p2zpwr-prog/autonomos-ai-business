import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ingestNormalizedPaymentWebhook, verifySharedSecretWebhook } from "../payments/webhook-service.js";

const secret = "test-webhook-secret-that-is-at-least-32-bytes";
const orderId = "123e4567-e89b-42d3-a456-426614174001";
const event = { orderId, providerEventId: "evt_1001", eventType: "payment.succeeded", amountMinor: 149000, currency: "TRY" };
const rawBody = JSON.stringify(event);
const signature = createHmac("sha256", secret).update(rawBody).digest("hex");

test("shared-secret webhook verification rejects tampering and weak secrets", () => {
  assert.equal(verifySharedSecretWebhook({ rawBody, signature, secret }), true);
  assert.equal(verifySharedSecretWebhook({ rawBody: rawBody + " ", signature, secret }), false);
  assert.equal(verifySharedSecretWebhook({ rawBody, signature, secret: "short" }), false);
});

test("signed successful payment is persisted, order marked paid and gross ledgered", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "pending" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [] };
      if (sql.includes("SELECT COALESCE(SUM(amount_minor)") && sql.includes("payment.succeeded")) return { rows: [{ captured_minor: "0" }] };
      if (sql.includes("INSERT INTO payment_events")) return { rows: [{ id: "payment-event-id" }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = { connect: async () => client };
  const result = await ingestNormalizedPaymentWebhook({ pool, provider: "example-pay", rawBody, signature, secret });
  assert.equal(result.status, 202);
  assert.equal(result.body.verified, true);
  assert.ok(calls.some(call => call.sql.includes("UPDATE orders SET status = 'paid'")));
  assert.ok(calls.some(call => call.sql.includes("'revenue'")));
  assert.ok(calls.some(call => call.sql.includes("payment.webhook_verified")));
  assert.equal(calls[0].sql, "BEGIN");
  assert.equal(calls.at(-1).sql, "COMMIT");
});

test("duplicate provider event is idempotent and does not create a second ledger entry", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "paid" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [{ order_id: orderId, event_type: "payment.succeeded", amount_minor: "149000", currency: "TRY" }] };
      if (sql.includes("INSERT INTO payment_events")) return { rows: [] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody, signature, secret });
  assert.equal(result.status, 200);
  assert.equal(result.body.duplicate, true);
  assert.equal(calls.some(sql => sql.includes("INSERT INTO ledger_entries")), false);
  assert.equal(calls.at(-1), "COMMIT");
});

test("payment currency mismatch is rejected before event persistence", async () => {
  const client = {
    async query(sql) {
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "USD", status: "pending" }] };
      throw new Error("Payment event must not be persisted");
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody, signature, secret });
  assert.equal(result.status, 409);
  assert.equal(result.body.error.includes("eşleşmiyor"), true);
});

test("invalid signature is rejected before database access", async () => {
  const result = await ingestNormalizedPaymentWebhook({
    pool: { connect: async () => { throw new Error("database must not be touched"); } },
    provider: "example-pay", rawBody, signature: "0".repeat(64), secret
  });
  assert.equal(result.status, 401);
});

test("signed provider fee is recorded as a fee, never gross revenue", async () => {
  const feeEvent = { ...event, providerEventId: "evt_fee_1001", eventType: "payment.fee", amountMinor: 450 };
  const feeRaw = JSON.stringify(feeEvent);
  const feeSignature = createHmac("sha256", secret).update(feeRaw).digest("hex");
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "paid" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [] };
      if (sql.includes("INSERT INTO payment_events")) return { rows: [{ id: "fee-event-id" }] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody: feeRaw, signature: feeSignature, secret });
  assert.equal(result.status, 202);
  assert.ok(statements.some(sql => sql.includes("'fee'")));
  assert.equal(statements.some(sql => sql.includes("'revenue'")), false);
});

test("cumulative refunds cannot exceed the original order amount", async () => {
  const refundEvent = { ...event, providerEventId: "evt_refund_over", eventType: "payment.partially_refunded", amountMinor: 200 };
  const refundRaw = JSON.stringify(refundEvent);
  const refundSignature = createHmac("sha256", secret).update(refundRaw).digest("hex");
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "1000", currency: "TRY", status: "paid" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [] };
      if (sql.includes("SELECT COALESCE(SUM(amount_minor)") && sql.includes("payment.succeeded")) return { rows: [{ captured_minor: "1000" }] };
      if (sql.includes("SELECT COALESCE(SUM(amount_minor)") && sql.includes("payment.partially_refunded")) return { rows: [{ refunded_minor: "900" }] };
      throw new Error("Unexpected SQL during over-refund validation");
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody: refundRaw, signature: refundSignature, secret });
  assert.equal(result.status, 409);
  assert.ok(statements.includes("ROLLBACK"));
  // The event is tentatively inserted inside the transaction, then rolled back;
  // no ledger or audit side effects may be committed.
  assert.equal(statements.some(sql => sql.includes("INSERT INTO ledger_entries")), false);
  assert.equal(statements.some(sql => sql.includes("INSERT INTO audit_events")), false);
});

test("provider event ID collision with different payment content is rejected", async () => {
  const conflictingEvent = { ...event, orderId: "123e4567-e89b-42d3-a456-426614174099", amountMinor: 149000 };
  const conflictingRaw = JSON.stringify(conflictingEvent);
  const conflictingSignature = createHmac("sha256", secret).update(conflictingRaw).digest("hex");
  const client = {
    async query(sql) {
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: conflictingEvent.orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "pending" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [{ order_id: orderId, event_type: "payment.succeeded", amount_minor: "149000", currency: "TRY" }] };
      if (sql.includes("INSERT INTO payment_events")) return { rows: [] };
      return { rows: [] };
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody: conflictingRaw, signature: conflictingSignature, secret });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /farklı bir ödeme içeriğiyle/);
});

test("a second distinct successful capture for an already-paid order is rejected", async () => {
  const secondCapture = { ...event, providerEventId: "evt_second_capture" };
  const secondRaw = JSON.stringify(secondCapture);
  const secondSignature = createHmac("sha256", secret).update(secondRaw).digest("hex");
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "paid" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [] };
      if (sql.includes("SELECT COALESCE(SUM(amount_minor)") && sql.includes("payment.succeeded")) return { rows: [{ captured_minor: "149000" }] };
      throw new Error("No second capture may be persisted");
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody: secondRaw, signature: secondSignature, secret });
  assert.equal(result.status, 409);
  assert.ok(statements.includes("ROLLBACK"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO payment_events")), false);
  assert.equal(statements.some(sql => sql.includes("INSERT INTO ledger_entries")), false);
});

test("refund is rejected when the order has no verified successful capture", async () => {
  const refundEvent = { ...event, providerEventId: "evt_refund_without_capture", eventType: "payment.refunded", amountMinor: 149000 };
  const refundRaw = JSON.stringify(refundEvent);
  const refundSignature = createHmac("sha256", secret).update(refundRaw).digest("hex");
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "pending" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [] };
      throw new Error("Refund must be rejected before capture lookup or persistence");
    },
    release() {}
  };
  const result = await ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody: refundRaw, signature: refundSignature, secret });
  assert.equal(result.status, 409);
  assert.ok(statements.includes("ROLLBACK"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO payment_events")), false);
  assert.equal(statements.some(sql => sql.includes("INSERT INTO ledger_entries")), false);
});

test("unexpected unique constraint errors are not reported as verified duplicate payments", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("SELECT id, business_id, total_minor")) return { rows: [{ id: orderId, business_id: "123e4567-e89b-42d3-a456-426614174000", total_minor: "149000", currency: "TRY", status: "pending" }] };
      if (sql.includes("SELECT order_id, event_type, amount_minor, currency FROM payment_events")) return { rows: [] };
      if (sql.includes("SELECT COALESCE(SUM(amount_minor)")) return { rows: [{ captured_minor: "0" }] };
      if (sql.includes("INSERT INTO payment_events")) {
        const error = new Error("unexpected unique constraint violation");
        error.code = "23505";
        throw error;
      }
      return { rows: [] };
    },
    release() {}
  };
  await assert.rejects(
    ingestNormalizedPaymentWebhook({ pool: { connect: async () => client }, provider: "example-pay", rawBody, signature, secret }),
    /unexpected unique constraint violation/
  );
  assert.ok(statements.includes("ROLLBACK"));
  assert.equal(statements.some(sql => sql.includes("INSERT INTO ledger_entries")), false);
});
