import { createHmac, timingSafeEqual } from "node:crypto";

const providerPattern = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const eventIdPattern = /^[a-zA-Z0-9._:-]{1,180}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function verifySharedSecretWebhook({ rawBody, signature, secret }) {
  if (typeof rawBody !== "string" || !rawBody || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) || typeof secret !== "string" || secret.length < 32) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const supplied = Buffer.from(signature, "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function ingestNormalizedPaymentWebhook({ pool, provider, rawBody, signature, secret }) {
  if (!providerPattern.test(provider)) return { status: 400, body: { error: "Geçersiz ödeme sağlayıcısı." } };
  if (!verifySharedSecretWebhook({ rawBody, signature, secret })) return { status: 401, body: { error: "Webhook imzası doğrulanamadı." } };
  let event;
  try { event = JSON.parse(rawBody); } catch { return { status: 400, body: { error: "Webhook JSON biçimi geçersiz." } }; }
  if (!event || typeof event !== "object" || Array.isArray(event)) return { status: 400, body: { error: "Webhook nesnesi gerekli." } };
  const { orderId, providerEventId, eventType, amountMinor, currency } = event;
  if (!uuidPattern.test(String(orderId || "")) || !eventIdPattern.test(String(providerEventId || "")) || !["payment.succeeded", "payment.failed", "payment.refunded", "payment.partially_refunded", "payment.fee"].includes(eventType) || !Number.isSafeInteger(amountMinor) || amountMinor < 0 || !/^[A-Z]{3}$/.test(String(currency || ""))) {
    return { status: 400, body: { error: "Normalize edilmiş ödeme olayı zorunlu alanları içermiyor." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const orderResult = await client.query(
      "SELECT id, business_id, total_minor, currency, status FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return { status: 404, body: { error: "Sipariş bulunamadı." } };
    }
    if (String(order.currency).trim().toUpperCase() !== currency || (eventType === "payment.succeeded" && String(order.total_minor) !== String(amountMinor))) {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Ödeme tutarı veya para birimi siparişle eşleşmiyor." } };
    }
    const priorEventResult = await client.query(
      "SELECT order_id, event_type, amount_minor, currency FROM payment_events WHERE provider = $1 AND provider_event_id = $2",
      [provider, providerEventId]
    );
    if (priorEventResult.rows[0]) {
      const existing = priorEventResult.rows[0];
      const sameEvent = String(existing.order_id) === String(orderId)
        && existing.event_type === eventType
        && String(existing.amount_minor) === String(amountMinor)
        && String(existing.currency).trim().toUpperCase() === currency;
      await client.query("COMMIT");
      if (!sameEvent) return { status: 409, body: { error: "Sağlayıcı olay kimliği farklı bir ödeme içeriğiyle tekrar kullanıldı." } };
      return { status: 200, body: { ok: true, duplicate: true, verified: true } };
    }
    if (eventType === "payment.succeeded") {
      const priorCapture = await client.query(
        "SELECT COALESCE(SUM(amount_minor), 0)::text AS captured_minor FROM payment_events WHERE order_id = $1 AND verified = true AND event_type = 'payment.succeeded'",
        [orderId]
      );
      if (BigInt(priorCapture.rows[0]?.captured_minor || "0") > 0n || order.status !== "pending") {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "Sipariş için daha önce tahsilat kaydı var veya sipariş ödeme kabul etmiyor." } };
      }
    }
    if (eventType === "payment.refunded" || eventType === "payment.partially_refunded") {
      if (!["paid", "fulfilled"].includes(order.status)) {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "Yalnızca tahsil edilmiş ve henüz tamamen iade edilmemiş siparişler iade edilebilir." } };
      }
      const captureResult = await client.query(
        "SELECT COALESCE(SUM(amount_minor), 0)::text AS captured_minor FROM payment_events WHERE order_id = $1 AND verified = true AND event_type = 'payment.succeeded'",
        [orderId]
      );
      const refundResult = await client.query(
        "SELECT COALESCE(SUM(amount_minor), 0)::text AS refunded_minor FROM payment_events WHERE order_id = $1 AND verified = true AND event_type IN ('payment.refunded', 'payment.partially_refunded')",
        [orderId]
      );
      const captured = BigInt(captureResult.rows[0]?.captured_minor || "0");
      const alreadyRefunded = BigInt(refundResult.rows[0]?.refunded_minor || "0");
      if (captured <= 0n || alreadyRefunded + BigInt(amountMinor) > captured) {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "İade toplamı doğrulanmış tahsilat tutarını aşamaz." } };
      }
    }
    const inserted = await client.query(
      `INSERT INTO payment_events (order_id, provider, provider_event_id, event_type, amount_minor, currency, verified, raw_event)
       VALUES ($1, $2, $3, $4, $5, $6, true, $7::jsonb)
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING id`,
      [orderId, provider, providerEventId, eventType, amountMinor, currency, JSON.stringify(event)]
    );
    if (!inserted.rows[0]) {
      const existingResult = await client.query(
        "SELECT order_id, event_type, amount_minor, currency FROM payment_events WHERE provider = $1 AND provider_event_id = $2",
        [provider, providerEventId]
      );
      const existing = existingResult.rows[0];
      const sameEvent = existing
        && String(existing.order_id) === String(orderId)
        && existing.event_type === eventType
        && String(existing.amount_minor) === String(amountMinor)
        && String(existing.currency).trim().toUpperCase() === currency;
      await client.query("COMMIT");
      if (!sameEvent) return { status: 409, body: { error: "Sağlayıcı olay kimliği farklı bir ödeme içeriğiyle tekrar kullanıldı." } };
      return { status: 200, body: { ok: true, duplicate: true, verified: true } };
    }
    if (eventType === "payment.succeeded") {
      await client.query(
        "UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'pending'",
        [orderId]
      );
      await client.query(
        `INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description)
         VALUES ($1, $2, 'revenue', $3, $4, $5, $6, 'Provider-signature-verified payment gross amount')
         ON CONFLICT DO NOTHING`,
        [order.business_id, orderId, amountMinor, currency, `webhook:${provider}`, providerEventId]
      );
    } else if (eventType === "payment.fee") {
      await client.query(
        "INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description) VALUES ($1, $2, 'fee', $3, $4, $5, $6, 'Provider processing fee') ON CONFLICT DO NOTHING",
        [order.business_id, orderId, amountMinor, currency, `webhook:${provider}`, providerEventId]
      );
    } else if (eventType === "payment.refunded" || eventType === "payment.partially_refunded") {
      await client.query(
        "INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description) VALUES ($1, $2, 'refund', $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING",
        [order.business_id, orderId, amountMinor, currency, `webhook:${provider}`, providerEventId, eventType]
      );
      const refundTotal = await client.query(
        "SELECT COALESCE(SUM(amount_minor), 0)::text AS refunded_minor FROM payment_events WHERE order_id = $1 AND verified = true AND event_type IN ('payment.refunded', 'payment.partially_refunded')",
        [orderId]
      );
      if (BigInt(refundTotal.rows[0]?.refunded_minor || "0") >= BigInt(order.total_minor)) {
        await client.query("UPDATE orders SET status = 'refunded' WHERE id = $1", [orderId]);
      }
    }
    await client.query(
      "INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'provider', $2, 'payment.webhook_verified', $3::jsonb)",
      [order.business_id, provider, JSON.stringify({ orderId, providerEventId, eventType, amountMinor, currency })]
    );
    await client.query("COMMIT");
    return { status: 202, body: { ok: true, duplicate: false, verified: true } };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") return { status: 200, body: { ok: true, duplicate: true, verified: true } };
    throw error;
  } finally {
    client.release();
  }
}
