import { randomUUID } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidIban(value) {
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(value)) return false;
  const rearranged = value.slice(4) + value.slice(0, 4);
  const digits = rearranged.replace(/[A-Z]/g, character => String(character.charCodeAt(0) - 55));
  try { return BigInt(digits) % 97n === 1n; } catch { return false; }
}
function settings(env) {
  const bankName = (env.MANUAL_TRANSFER_BANK_NAME || "").trim();
  const accountName = (env.MANUAL_TRANSFER_ACCOUNT_NAME || "").trim();
  const iban = (env.MANUAL_TRANSFER_IBAN || "").replace(/\s+/g, "").toUpperCase();
  const currency = (env.MANUAL_TRANSFER_CURRENCY || "TRY").toUpperCase();
  if (!bankName || !accountName || !isValidIban(iban) || !/^[A-Z]{3}$/.test(currency)) return null;
  return { bankName, accountName, iban, currency };
}

export function isManualTransferConfigured(env = process.env) { return settings(env) !== null; }

export async function handleManualTransfer({ req, res, url, pool, send, body, env = process.env }) {
  if (req.method === "POST" && url.pathname === "/api/real/payments/manual_transfer/checkout") {
    const config = settings(env);
    if (!config) return send(res, 503, { error: "Manuel havale henüz yapılandırılmadı. Banka adı, hesap sahibi ve IBAN sunucu ayarlarına eklenmeli." });
    const input = await body(req);
    const orderId = String(input.orderId || "");
    if (!UUID.test(orderId)) return send(res, 400, { error: "Geçerli orderId gerekli." });
    const found = await pool.query(
      `SELECT o.id, o.total_minor, o.currency, o.status, o.provider_order_id,
              p.status AS product_status, b.status AS business_status, b.legal_status
       FROM orders o JOIN products p ON p.id = o.product_id
       JOIN businesses b ON b.id = o.business_id WHERE o.id = $1`,
      [orderId]
    );
    const order = found.rows[0];
    if (!order) return send(res, 404, { error: "Sipariş bulunamadı." });
    if (order.status !== "pending" || order.provider_order_id) return send(res, 409, { error: "Sipariş zaten işleme alınmış veya ödeme başlatılmış." });
    if (order.product_status !== "published" || order.business_status !== "selling" || order.legal_status !== "registered") return send(res, 409, { error: "Ödeme için ürün yayımlanmış, işletme satışa açık ve yasal kaydı tamamlanmış olmalı." });
    if (order.currency !== config.currency) return send(res, 409, { error: "Sipariş para birimi, havale hesabının yapılandırılmış para birimiyle eşleşmiyor." });
    const reference = "JARVIS-" + randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
    const saved = await pool.query(
      "UPDATE orders SET provider_order_id = $2 WHERE id = $1 AND status = 'pending' AND provider_order_id IS NULL RETURNING id",
      [order.id, "manual_transfer:" + reference]
    );
    if (!saved.rows[0]) return send(res, 409, { error: "Havale talimatı siparişe bağlanamadı. Yeniden deneyin." });
    return send(res, 200, {
      ok: true, provider: "manual_transfer", status: "awaiting_manual_reconciliation",
      bankName: config.bankName, accountName: config.accountName, iban: config.iban,
      amountMinor: Number(order.total_minor), currency: order.currency, reference,
      instruction: "Açıklama alanına sipariş referansını yazın. Para hesaba geçip banka hareketi kontrol edilmeden sipariş ödenmiş sayılmaz."
    });
  }

  if (req.method === "POST" && url.pathname === "/api/real/payments/manual_transfer/confirm") {
    const input = await body(req);
    const orderId = String(input.orderId || "");
    const reference = String(input.reference || "").trim().toUpperCase();
    if (!UUID.test(orderId) || !/^JARVIS-[A-F0-9]{12}$/.test(reference)) return send(res, 400, { error: "Geçerli orderId ve havale referansı gerekli." });
    if (input.confirmBankStatement !== true) return send(res, 400, { error: "Ödeme onayı için banka hareketinin gerçekten kontrol edildiğine dair açık onay gerekli." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query("SELECT id, business_id, total_minor, currency, status, provider_order_id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      const order = found.rows[0];
      if (!order || order.provider_order_id !== "manual_transfer:" + reference) { await client.query("ROLLBACK"); return send(res, 404, { error: "Havale referansı bu siparişle eşleşmiyor." }); }
      if (order.status !== "pending") { await client.query("ROLLBACK"); return send(res, 409, { error: "Sipariş zaten sonuçlandırılmış." }); }
      await client.query(
        `INSERT INTO payment_events (order_id, provider, provider_event_id, event_type, amount_minor, currency, verified, raw_event)
        VALUES ($1, 'manual_transfer', $2, 'payment.manually_verified', $3, $4, true, $5::jsonb) ON CONFLICT (provider, provider_event_id) DO NOTHING`,
        [order.id, reference, Number(order.total_minor), order.currency, JSON.stringify({ reference, verificationMethod: "owner_bank_statement_review" })]
      );
      await client.query("UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'pending'", [order.id]);
      await client.query(
        `INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description)
        VALUES ($1, $2, 'revenue', $3, $4, 'verified_payment', $5, 'Manually reconciled bank transfer')
        ON CONFLICT (order_id) WHERE order_id IS NOT NULL AND entry_type = 'revenue' AND source = 'verified_payment' DO NOTHING`,
        [order.business_id, order.id, Number(order.total_minor), order.currency, reference]
      );
      await client.query(
        "INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'user', 'owner', 'payment.manually_verified', $2::jsonb)",
        [order.business_id, JSON.stringify({ orderId: order.id, reference, amountMinor: Number(order.total_minor), currency: order.currency, verificationMethod: "owner_bank_statement_review" })]
      );
      await client.query("COMMIT");
      return send(res, 200, { ok: true, orderId: order.id, status: "paid", verificationMethod: "manual_bank_statement_review" });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  return false;
}
