import { createHmac, randomUUID } from "node:crypto";
import { isIP } from "node:net";

const INIT_PATH = "/payment/iyzipos/checkoutform/initialize/auth/ecom";
const RETRIEVE_PATH = "/payment/iyzipos/checkoutform/auth/ecom/detail";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const checkoutPageHosts = new Set(["sandbox-cpp.iyzipay.com", "cpp.iyzipay.com", "sandbox-api.iyzipay.com", "api.iyzipay.com"]);

function isAllowedPaymentPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && checkoutPageHosts.has(url.hostname)
      && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function buildIyziAuthorization({ apiKey, secretKey, uriPath, bodyString, randomKey = randomUUID().replaceAll("-", "") }) {
  if (!apiKey || !secretKey || !uriPath?.startsWith("/")) throw new Error("iyzico API credentials and path are required.");
  const signature = createHmac("sha256", secretKey).update(randomKey + uriPath + (bodyString || ""), "utf8").digest("hex");
  const authorizationString = `apiKey:${apiKey}&randomKey:${randomKey}&signature:${signature}`;
  return { authorization: `IYZWSv2 ${Buffer.from(authorizationString, "utf8").toString("base64")}`, randomKey };
}

async function iyzicoPost({ env, uriPath, payload, fetchImpl = fetch }) {
  const apiKey = env.IYZICO_API_KEY || "";
  const secretKey = env.IYZICO_SECRET_KEY || "";
  const baseUrl = (env.IYZICO_BASE_URL || "https://sandbox-api.iyzipay.com").replace(/\/$/, "");
  if (!apiKey || !secretKey) return { ok: false, status: 503, error: "iyzico API anahtarları yapılandırılmadı." };
  if (!baseUrl.startsWith("https://") || !["https://sandbox-api.iyzipay.com", "https://api.iyzipay.com"].includes(baseUrl)) {
    return { ok: false, status: 503, error: "iyzico API adresi izin verilen HTTPS ortamlarından biri olmalı." };
  }
  const bodyString = JSON.stringify(payload);
  const { authorization, randomKey } = buildIyziAuthorization({ apiKey, secretKey, uriPath, bodyString });
  const response = await fetchImpl(baseUrl + uriPath, {
    method: "POST",
    headers: { Authorization: authorization, "x-iyzi-rnd": randomKey, "Content-Type": "application/json" },
    body: bodyString,
    signal: AbortSignal.timeout(15000)
  });
  let data;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok || !data || data.status !== "success") {
    return { ok: false, status: 502, error: data?.errorMessage || "iyzico isteği başarısız oldu.", providerCode: data?.errorCode || null };
  }
  return { ok: true, data };
}

function normalizeBuyer(input, ip) {
  const buyer = input?.buyer || {};
  const address = input?.billingAddress || {};
  const text = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
  const normalized = {
    id: text(buyer.id, 64) || randomUUID(),
    name: text(buyer.name, 100),
    surname: text(buyer.surname, 100),
    identityNumber: text(buyer.identityNumber, 11),
    email: text(buyer.email, 254),
    gsmNumber: text(buyer.gsmNumber, 20).replace(/[\s()-]/g, ""),
    registrationAddress: text(address.address, 500),
    city: text(address.city, 100),
    country: text(address.country, 100) || "Turkey",
    zipCode: text(address.zipCode, 20),
    ip: text(ip, 64)
  };
  if (!normalized.name || !normalized.surname || !/^\d{11}$/.test(normalized.identityNumber)
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized.email)
    || !/^\+?[0-9]{10,15}$/.test(normalized.gsmNumber.replace(/[\s()-]/g, ""))
    || !normalized.registrationAddress || !normalized.city || isIP(normalized.ip) === 0) {
    return { error: "iyzico için alıcı bilgileri, fatura adresi ve doğrulanabilir istemci IP adresi eksiksiz olmalı." };
  }
  return { value: normalized };
}

function toMajor(minor) {
  const value = Number(minor);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid minor-unit amount.");
  return (value / 100).toFixed(2);
}
function toMinor(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  const minor = Math.round(number * 100);
  return Number.isSafeInteger(minor) ? minor : null;
}

export async function initializeIyziCheckout({ pool, orderId, input, ip, env = process.env, fetchImpl = fetch }) {
  if (env.PUBLIC_CHECKOUT_ENABLED !== "true" || env.IYZICO_CHECKOUT_ENABLED !== "true") return { status: 503, body: { error: "JARVIS çevrimiçi satış ve iyzico ödeme akışı henüz yönetici tarafından etkinleştirilmedi." } };
  if (!uuidPattern.test(String(orderId || ""))) return { status: 400, body: { error: "Geçerli sipariş numarası gerekli." } };
  const buyerResult = normalizeBuyer(input, ip);
  if (buyerResult.error) return { status: 400, body: { error: buyerResult.error } };

  // Serialize checkout initialization per order. The row lock remains held while
  // contacting iyzico so concurrent requests reuse one live hosted-payment session.
  const client = typeof pool.connect === "function"
    ? await pool.connect()
    : { query: pool.query.bind(pool), release() {} };
  try {
    await client.query("BEGIN");
    const orderResult = await client.query(
      `SELECT o.id, o.total_minor, o.currency, o.status, p.id AS product_id, p.name AS product_name,
              p.status AS product_status, b.status AS business_status
       FROM orders o JOIN products p ON p.id = o.product_id
       JOIN businesses b ON b.id = o.business_id WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return { status: 404, body: { error: "Sipariş bulunamadı." } };
    }
    if (order.product_status !== "published" || order.business_status !== "selling") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Ürün veya işletme satışa kapatıldığı için ödeme başlatılamaz." } };
    }
    if (order.status !== "pending") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Yalnızca bekleyen siparişler için ödeme başlatılabilir." } };
    }
    if (order.currency !== "TRY") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Bu iyzico akışı şu anda yalnızca TRY siparişlerini destekliyor." } };
    }

    const activeSession = await client.query(
      `SELECT token, payment_page_url, expires_at, status FROM iyzico_checkout_sessions
       WHERE order_id = $1 AND status IN ('initialized','review')
       ORDER BY created_at DESC LIMIT 1`,
      [order.id]
    );
    if (activeSession.rows[0]) {
      const existing = activeSession.rows[0];
      const sessionExpired = new Date(existing.expires_at).getTime() <= Date.now();
      await client.query("COMMIT");
      if (existing.status === "review") {
        return { status: 409, body: { error: "Ödeme sağlayıcısının güvenlik incelemesi sonuçlanmadan yeni tahsilat başlatılamaz." } };
      }
      if (!sessionExpired && existing.payment_page_url && isAllowedPaymentPageUrl(existing.payment_page_url)) {
        return { status: 200, body: { ok: true, paymentPageUrl: existing.payment_page_url, expiresInSeconds: 1800, reused: true } };
      }

      // Local expiry is not proof that the provider checkout has ended. Ask iyzico
      // for its authoritative result before deciding whether a retry is safe.
      let reconciliation;
      try {
        reconciliation = await completeIyziCheckout({ pool, token: existing.token, env, fetchImpl });
      } catch {
        return { status: 503, body: { error: "Önceki ödeme oturumu iyzico üzerinden doğrulanamadı. Çift tahsilat riskini önlemek için yeni ödeme başlatılmadı; daha sonra tekrar deneyin." } };
      }
      if (reconciliation.status !== 200) {
        return { status: 409, body: { error: "Önceki ödeme oturumunun sonucu iyzico tarafından henüz doğrulanamadı. Yeni ödeme başlatılmadı." } };
      }
      if (reconciliation.body?.paid) {
        return { status: 409, body: { error: "Ödeme iyzico tarafından onaylandı; aynı sipariş için yeni tahsilat başlatılamaz." } };
      }
      if (reconciliation.body?.pendingReview) {
        return { status: 409, body: { error: "Ödeme iyzico güvenlik incelemesinde. Sonuçlanmadan yeni tahsilat başlatılamaz." } };
      }
      if (reconciliation.body?.paid === false) {
        // Provider-confirmed failure is terminal for this token; a fresh checkout
        // can now be initialized against the still-pending order.
        return initializeIyziCheckout({ pool, orderId, input, ip, env, fetchImpl });
      }
      return { status: 409, body: { error: "Önceki ödeme oturumunun sonucu kesin değil. Yeni ödeme başlatılmadı." } };
    }

    const amount = toMajor(order.total_minor);
    const address = {
      address: buyerResult.value.registrationAddress,
      contactName: `${buyerResult.value.name} ${buyerResult.value.surname}`,
      city: buyerResult.value.city,
      country: buyerResult.value.country,
      ...(buyerResult.value.zipCode ? { zipCode: buyerResult.value.zipCode } : {})
    };
    const payload = {
      locale: "tr",
      conversationId: order.id,
      price: amount,
      paidPrice: amount,
      currency: "TRY",
      basketId: order.id,
      paymentGroup: "PRODUCT",
      callbackUrl: `${String(env.PUBLIC_BASE_URL || "").replace(/\/$/, "")}/api/payments/iyzico/callback`,
      buyer: buyerResult.value,
      billingAddress: address,
      basketItems: [{
        id: order.product_id,
        name: String(order.product_name).slice(0, 100),
        category1: "Dijital Hizmet",
        itemType: "VIRTUAL",
        price: amount
      }]
    };
    if (!payload.callbackUrl.startsWith("https://")) {
      await client.query("ROLLBACK");
      return { status: 503, body: { error: "PUBLIC_BASE_URL geçerli HTTPS adresi olarak yapılandırılmalı." } };
    }
    const provider = await iyzicoPost({ env, uriPath: INIT_PATH, payload, fetchImpl });
    if (!provider.ok) {
      await client.query("ROLLBACK");
      return { status: provider.status, body: { error: provider.error, providerCode: provider.providerCode } };
    }
    const token = String(provider.data.token || "");
    const paymentPageUrl = String(provider.data.paymentPageUrl || "");
    if (!token || !isAllowedPaymentPageUrl(paymentPageUrl)) {
      await client.query("ROLLBACK");
      return { status: 502, body: { error: "iyzico güvenli ödeme sayfası yanıtı doğrulanamadı." } };
    }
    const inserted = await client.query(
      `INSERT INTO iyzico_checkout_sessions (order_id, token, conversation_id, status, expires_at, payment_page_url)
       VALUES ($1, $2, $3, 'initialized', now() + interval '30 minutes', $4)
       ON CONFLICT (token) DO NOTHING RETURNING id`,
      [order.id, token, order.id, paymentPageUrl]
    );
    if (!inserted.rows[0]) {
      await client.query("ROLLBACK");
      return { status: 502, body: { error: "iyzico ödeme oturumu güvenli biçimde kaydedilemedi." } };
    }
    await client.query("COMMIT");
    return { status: 201, body: { ok: true, paymentPageUrl, expiresInSeconds: 1800 } };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function completeIyziCheckout({ pool, token, env = process.env, fetchImpl = fetch }) {
  if (typeof token !== "string" || token.length < 8 || token.length > 200) return { status: 400, body: { error: "iyzico ödeme tokenı geçersiz." } };
  const sessionResult = await pool.query(
    `SELECT s.order_id, s.status AS session_status, o.business_id, o.total_minor, o.currency, o.status AS order_status
     FROM iyzico_checkout_sessions s JOIN orders o ON o.id = s.order_id
     WHERE s.token = $1`,
    [token]
  );
  const session = sessionResult.rows[0];
  if (!session) return { status: 404, body: { error: "Ödeme oturumu bulunamadı veya süresi doldu." } };
  if (session.session_status === "succeeded" && session.order_status === "paid") return { status: 200, body: { ok: true, paid: true, duplicate: true } };

  const provider = await iyzicoPost({
    env, uriPath: RETRIEVE_PATH, payload: { locale: "tr", conversationId: session.order_id, token }, fetchImpl
  });
  if (!provider.ok) return { status: provider.status, body: { error: provider.error, providerCode: provider.providerCode } };
  const result = provider.data;
  const priceMinor = toMinor(result.price);
  const paidMinor = toMinor(result.paidPrice);
  if (result.basketId !== session.order_id || result.currency !== session.currency
    || priceMinor !== Number(session.total_minor) || paidMinor !== Number(session.total_minor)) {
    await pool.query("UPDATE iyzico_checkout_sessions SET status = 'mismatch', provider_result = $2::jsonb WHERE token = $1", [token, JSON.stringify({ status: result.status, paymentStatus: result.paymentStatus, basketId: result.basketId, currency: result.currency, price: result.price, paidPrice: result.paidPrice })]);
    return { status: 409, body: { error: "iyzico ödeme tutarı, sepeti veya para birimi siparişle eşleşmedi." } };
  }
  if (result.paymentStatus !== "SUCCESS" || Number(result.fraudStatus) !== 1 || !result.paymentId) {
    const nextStatus = result.paymentStatus === "FAILURE" || Number(result.fraudStatus) === -1 ? "failed" : "review";
    await pool.query("UPDATE iyzico_checkout_sessions SET status = $2, provider_result = $3::jsonb WHERE token = $1", [token, nextStatus, JSON.stringify({ paymentStatus: result.paymentStatus, fraudStatus: result.fraudStatus, errorCode: result.errorCode || null })]);
    return { status: 200, body: { ok: true, paid: false, pendingReview: nextStatus === "review" } };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query("SELECT id, business_id, total_minor, currency, status FROM orders WHERE id = $1 FOR UPDATE", [session.order_id]);
    const order = locked.rows[0];
    if (!order || order.currency !== "TRY" || Number(order.total_minor) !== priceMinor) {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Sipariş ödeme doğrulaması sırasında değişti." } };
    }
    const eventId = String(result.paymentId);
    if (order.status === "paid") {
      const existing = await client.query(
        `SELECT order_id, amount_minor, currency, verified FROM payment_events
         WHERE provider = 'iyzico' AND provider_event_id = $1`,
        [eventId]
      );
      const prior = existing.rows[0];
      if (prior && String(prior.order_id) === String(order.id)
        && Number(prior.amount_minor) === paidMinor && prior.currency === "TRY" && prior.verified === true) {
        await client.query("UPDATE iyzico_checkout_sessions SET status = 'succeeded' WHERE token = $1", [token]);
        await client.query("COMMIT");
        return { status: 200, body: { ok: true, paid: true, duplicate: true } };
      }
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Sipariş daha önce farklı bir ödeme olayıyla sonuçlandırılmış." } };
    }
    if (order.status !== "pending") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Yalnızca bekleyen siparişler ödeme ile sonuçlandırılabilir." } };
    }
    const inserted = await client.query(
      `INSERT INTO payment_events (order_id, provider, provider_event_id, event_type, amount_minor, currency, verified, raw_event)
       VALUES ($1, 'iyzico', $2, 'payment.succeeded', $3, 'TRY', true, $4::jsonb)
       ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id`,
      [order.id, eventId, paidMinor, JSON.stringify({ paymentId: eventId, token, paymentStatus: result.paymentStatus, fraudStatus: result.fraudStatus, price: result.price, paidPrice: result.paidPrice })]
    );
    if (!inserted.rows[0]) {
      const existing = await client.query(
        `SELECT order_id, amount_minor, currency, verified FROM payment_events
         WHERE provider = 'iyzico' AND provider_event_id = $1`,
        [eventId]
      );
      const prior = existing.rows[0];
      if (prior && String(prior.order_id) === String(order.id)
        && Number(prior.amount_minor) === paidMinor && prior.currency === "TRY" && prior.verified === true) {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "Ödeme olayı zaten işlendi; sipariş durumu yeniden kontrol edilmeli." } };
      }
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "iyzico ödeme kimliği başka bir siparişle çakıştı." } };
    }
    {
      const updated = await client.query("UPDATE orders SET status = 'paid', provider_order_id = $2 WHERE id = $1 AND status = 'pending' RETURNING id", [order.id, eventId]);
      if (!updated.rows[0]) {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "Sipariş ödeme sırasında güncellenemedi." } };
      }
      await client.query(
        `INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description)
         VALUES ($1, $2, 'revenue', $3, 'TRY', 'iyzico:checkout-form', $4, 'iyzico retrieve-confirmed gross payment') ON CONFLICT DO NOTHING`,
        [order.business_id, order.id, paidMinor, eventId]
      );
      const feeMinor = toMinor(Number(result.iyziCommissionFee || 0) + Number(result.iyziCommissionRateAmount || 0));
      if (feeMinor > 0) {
        await client.query(
          `INSERT INTO ledger_entries (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description)
           VALUES ($1, $2, 'fee', $3, 'TRY', 'iyzico:checkout-form', $4, 'iyzico-reported processing fees') ON CONFLICT DO NOTHING`,
          [order.business_id, order.id, feeMinor, eventId + ":fee"]
        );
      }
    }
    await client.query("UPDATE iyzico_checkout_sessions SET status = 'succeeded', provider_result = $2::jsonb WHERE token = $1", [token, JSON.stringify({ paymentId: eventId, paymentStatus: result.paymentStatus, fraudStatus: result.fraudStatus })]);
    await client.query("INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'provider', 'iyzico', 'payment.iyzico_retrieved', $2::jsonb)", [order.business_id, JSON.stringify({ orderId: order.id, paymentId: eventId, amountMinor: paidMinor, currency: "TRY" })]);
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, paid: true, duplicate: !inserted.rows[0] } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
