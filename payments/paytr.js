import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

const INIT_URL = "https://www.paytr.com/odeme/api/get-token";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createPaytrTokenSignature({ merchantId, userIp, merchantOid, email, paymentAmount, userBasket, noInstallment, maxInstallment, currency, testMode, merchantKey, merchantSalt }) {
  const hashString = merchantId + userIp + merchantOid + email + paymentAmount + userBasket + noInstallment + maxInstallment + currency + testMode;
  return createHmac("sha256", merchantKey).update(hashString + merchantSalt).digest("base64");
}

export function verifyPaytrCallbackHash({ merchantOid, merchantSalt, status, totalAmount, receivedHash, merchantKey }) {
  if (![merchantOid, merchantSalt, status, totalAmount, receivedHash, merchantKey].every(value => typeof value === "string" && value.length > 0)) return false;
  const expected = createHmac("sha256", merchantKey).update(merchantOid + merchantSalt + status + totalAmount).digest();
  let received;
  try { received = Buffer.from(receivedHash, "base64"); } catch { return false; }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function config(env) {
  const merchantId = env.PAYTR_MERCHANT_ID || "";
  const merchantKey = env.PAYTR_MERCHANT_KEY || "";
  const merchantSalt = env.PAYTR_MERCHANT_SALT || "";
  const okUrl = env.PAYTR_OK_URL || "";
  const failUrl = env.PAYTR_FAIL_URL || "";
  const callbackUrl = env.PAYTR_CALLBACK_URL || "";
  const testMode = env.PAYTR_TEST_MODE === "0" ? "0" : "1";
  if (!merchantId || !merchantKey || !merchantSalt || ![okUrl, failUrl, callbackUrl].every(value => /^https:\/\//i.test(value))) return null;
  return { merchantId, merchantKey, merchantSalt, okUrl, failUrl, callbackUrl, testMode };
}

async function readForm(req) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 12000) throw new Error("PayTR callback body too large"); }
  return new URLSearchParams(raw);
}

function currencyCode(value) { return value === "TL" ? "TRY" : value; }

export function isPaytrConfigured(env = process.env) { return config(env) !== null; }

export async function handlePaytrPayments({ req, res, url, pool, send, body, env = process.env }) {
  if (req.method === "POST" && url.pathname === "/api/real/payments/paytr/checkout") {
    const settings = config(env);
    if (!settings) return send(res, 503, { error: "PayTR henüz yapılandırılmadı. Üye işyeri kimliği, anahtarlar ve HTTPS dönüş adresleri gerekli." });
    const input = await body(req);
    const orderId = String(input.orderId || "");
    if (!UUID.test(orderId)) return send(res, 400, { error: "Geçerli orderId gerekli." });
    const buyer = input.buyer && typeof input.buyer === "object" ? input.buyer : {};
    const required = ["name", "email", "phone", "address"];
    if (required.some(key => typeof buyer[key] !== "string" || !buyer[key].trim())) return send(res, 400, { error: "PayTR için ad soyad, e-posta, telefon ve adres gerekli." });
    const email = buyer.email.trim().toLowerCase();
    if (email.length > 100 || /[^\x20-\x7E]/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: "PayTR için geçerli ve ASCII karakterli e-posta adresi gerekli." });
    const userIp = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim().replace(/^::ffff:/, "");
    if (!userIp || !isIP(userIp) || userIp.length > 39) return send(res, 400, { error: "PayTR için geçerli müşteri IP adresi alınamadı." });
    const found = await pool.query(
      `SELECT o.id, o.total_minor, o.currency, o.status, o.provider_order_id,
              p.id AS product_id, p.name AS product_name, p.status AS product_status,
              b.status AS business_status, b.legal_status
       FROM orders o JOIN products p ON p.id = o.product_id
       JOIN businesses b ON b.id = o.business_id WHERE o.id = $1`,
      [orderId]
    );
    const order = found.rows[0];
    if (!order) return send(res, 404, { error: "Sipariş bulunamadı." });
    if (order.status !== "pending" || order.provider_order_id) return send(res, 409, { error: "Sipariş zaten işleme alınmış veya ödeme başlatılmış." });
    if (order.product_status !== "published" || order.business_status !== "selling" || order.legal_status !== "registered") return send(res, 409, { error: "Ödeme için ürün yayımlanmış, işletme satışa açık ve yasal kaydı tamamlanmış olmalı." });
    const currency = order.currency === "TRY" ? "TL" : order.currency;
    if (!["TL", "EUR", "USD", "GBP", "RUB"].includes(currency)) return send(res, 400, { error: "PayTR bu siparişin para birimini desteklemiyor." });
    const amount = Number(order.total_minor);
    if (!Number.isSafeInteger(amount) || amount <= 0) return send(res, 400, { error: "Sipariş tutarı geçersiz." });
    const merchantOid = "JARVIS" + randomBytes(16).toString("hex").toUpperCase();
    const noInstallment = "1";
    const maxInstallment = "0";
    const basket = Buffer.from(JSON.stringify([[String(order.product_name).slice(0, 100), (amount / 100).toFixed(2), 1]]), "utf8").toString("base64");
    const paymentAmount = String(amount);
    const signature = createPaytrTokenSignature({ merchantId: settings.merchantId, userIp, merchantOid, email, paymentAmount, userBasket: basket, noInstallment: noInstallment, maxInstallment: maxInstallment, currency, testMode: settings.testMode, merchantKey: settings.merchantKey, merchantSalt: settings.merchantSalt });
    const params = new URLSearchParams({
      merchant_id: settings.merchantId, user_ip: userIp, merchant_oid: merchantOid, email,
      payment_amount: paymentAmount, currency, user_basket: basket, no_installment: noInstallment,
      max_installment: maxInstallment, paytr_token: signature, user_name: buyer.name.trim().slice(0, 60),
      user_address: buyer.address.trim().slice(0, 400), user_phone: buyer.phone.trim().slice(0, 20),
      merchant_ok_url: settings.okUrl, merchant_fail_url: settings.failUrl, timeout_limit: "30",
      test_mode: settings.testMode, debug_on: "0", lang: "tr"
    });
    try {
      const response = await fetch(INIT_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: params, signal: AbortSignal.timeout(20000) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.status !== "success" || typeof result.token !== "string") {
        console.error("PayTR token initialization failed:", String(result.reason || "provider_error").slice(0, 160));
        return send(res, 502, { error: "PayTR ödeme oturumu başlatılamadı." });
      }
      const saved = await pool.query("UPDATE orders SET provider_order_id = $2 WHERE id = $1 AND status = 'pending' AND provider_order_id IS NULL RETURNING id", [order.id, merchantOid]);
      if (!saved.rows[0]) return send(res, 409, { error: "PayTR oturumu siparişe bağlanamadı; yeni ödeme başlatılmadı." });
      return send(res, 200, { ok: true, provider: "paytr", iframeUrl: "https://www.paytr.com/odeme/guvenli/" + encodeURIComponent(result.token), status: "awaiting_payment" });
    } catch (error) {
      console.error("PayTR checkout request failed:", error.message);
      return send(res, 502, { error: "PayTR ödeme oturumu başlatılamadı." });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/payments/paytr/callback") {
    const settings = config(env);
    if (!settings) { res.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); return res.end("NOT CONFIGURED"); }
    try {
      const form = await readForm(req);
      const merchantOid = String(form.get("merchant_oid") || "");
      const status = String(form.get("status") || "");
      const totalAmountText = String(form.get("total_amount") || "");
      const receivedHash = String(form.get("hash") || "");
      if (!verifyPaytrCallbackHash({ merchantOid, merchantSalt: settings.merchantSalt, status, totalAmount: totalAmountText, receivedHash, merchantKey: settings.merchantKey })) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); return res.end("INVALID SIGNATURE");
      }
      const orderResult = await pool.query("SELECT id, business_id, total_minor, currency, status FROM orders WHERE provider_order_id = $1", [merchantOid]);
      const order = orderResult.rows[0];
      if (!order) { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); return res.end("ORDER NOT FOUND"); }
      const totalMinor = Number(totalAmountText);
      const callbackCurrency = currencyCode(String(form.get("currency") || (order.currency === "TRY" ? "TL" : order.currency)));
      const amountMatches = Number.isSafeInteger(totalMinor) && totalMinor === Number(order.total_minor);
      const currencyMatches = callbackCurrency === order.currency;
      const paid = status === "success" && amountMatches && currencyMatches;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [order.id]);
        if (!locked.rows[0]) throw new Error("Order disappeared during PayTR callback");
        await client.query(
          `INSERT INTO payment_events (order_id, provider, provider_event_id, event_type, amount_minor, currency, verified, raw_event)
           VALUES ($1, 'paytr', $2, $3, $4, $5, $6, $7::jsonb) ON CONFLICT (provider, provider_event_id) DO NOTHING`,
          [order.id, merchantOid, paid ? "payment.success" : "payment.not_confirmed", Number.isSafeInteger(totalMinor) && totalMinor >= 0 ? totalMinor : Number(order.total_minor), order.currency, paid, JSON.stringify({ status, totalAmount: totalAmountText, currency: callbackCurrency, paymentType: form.get("payment_type") || null, testMode: form.get("test_mode") || null })]
        );
        if (paid && locked.rows[0].status === "pending") {
          await client.query("UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'pending'", [order.id]);
          await client.query(
            `INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description)
             VALUES ($1, $2, 'revenue', $3, $4, 'verified_payment', $5, 'Verified PayTR gross customer payment')
             ON CONFLICT (order_id) WHERE order_id IS NOT NULL AND entry_type = 'revenue' AND source = 'verified_payment' DO NOTHING`,
            [order.business_id, order.id, totalMinor, order.currency, merchantOid]
          );
          await client.query("INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'provider', 'paytr', 'payment.verified', $2::jsonb)", [order.business_id, JSON.stringify({ orderId: order.id, merchantOid, amountMinor: totalMinor, currency: order.currency })]);
        }
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end("OK");
    } catch (error) {
      console.error("PayTR callback processing failed:", error.message);
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end("PROCESSING ERROR");
    }
  }
  return false;
}
