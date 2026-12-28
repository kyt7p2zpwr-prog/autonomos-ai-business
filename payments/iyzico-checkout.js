import { createHmac, randomBytes } from "node:crypto";

const INIT_PATH = "/payment/iyzipos/checkoutform/initialize/auth/ecom";
const RETRIEVE_PATH = "/payment/iyzipos/checkoutform/auth/ecom/detail";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sign(apiKey, secretKey, uriPath, bodyText) {
  const randomKey = `${Date.now()}${randomBytes(8).toString("hex")}`;
  const signature = createHmac("sha256", secretKey)
    .update(randomKey + uriPath + bodyText)
    .digest("hex");
  const auth = `apiKey:${apiKey}&randomKey:${randomKey}&signature:${signature}`;
  return {
    authorization: `IYZWSv2 ${Buffer.from(auth, "utf8").toString("base64")}`,
    randomKey,
  };
}

async function iyzicoRequest({ baseUrl, apiKey, secretKey, path, payload }) {
  const bodyText = JSON.stringify(payload);
  const auth = sign(apiKey, secretKey, path, bodyText);
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      authorization: auth.authorization,
      "x-iyzi-rnd": auth.randomKey,
      "content-type": "application/json",
    },
    body: bodyText,
    signal: AbortSignal.timeout(20000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status !== "success") {
    const error = new Error("iyzico ödeme sağlayıcısı isteği başarısız.");
    error.providerStatus = response.status;
    error.providerCode = result.errorCode || null;
    throw error;
  }
  return result;
}

function config(env) {
  const apiKey = env.IYZICO_API_KEY || "";
  const secretKey = env.IYZICO_SECRET_KEY || "";
  const baseUrl = (env.IYZICO_BASE_URL || "https://sandbox-api.iyzipay.com").replace(/\/$/, "");
  const callbackUrl = env.IYZICO_CALLBACK_URL || "";
  if (!apiKey || !secretKey || !callbackUrl) return null;
  if (!/^https:\/\//i.test(callbackUrl)) return null;
  if (!["https://sandbox-api.iyzipay.com", "https://api.iyzipay.com"].includes(baseUrl)) return null;
  return { apiKey, secretKey, baseUrl, callbackUrl };
}

function amountToMinor(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.round(number * 100);
}

async function readForm(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 8000) throw new Error("Callback body too large");
  }
  return new URLSearchParams(raw);
}

function callbackPage(message) {
  return `<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>JARVIS ödeme sonucu</title><body style="font:16px system-ui;background:#111;color:#eee;padding:40px"><main style="max-width:560px;margin:auto"><h1>JARVIS</h1><p>${message}</p><p>Bu pencereyi kapatıp sipariş durumunu kontrol edebilirsiniz.</p></main></body></html>`;
}

export function isIyzicoConfigured(env = process.env) { return config(env) !== null; }

export async function handleIyzicoPayments({ req, res, url, pool, send, body, env = process.env }) {
  if (req.method === "POST" && url.pathname === "/api/real/payments/iyzico/checkout") {
    const settings = config(env);
    if (!settings) return send(res, 503, { error: "iyzico henüz yapılandırılmadı. API anahtarı, gizli anahtar ve HTTPS callback adresi gerekli." });
    const input = await body(req);
    const orderId = String(input.orderId || "");
    if (!UUID.test(orderId)) return send(res, 400, { error: "Geçerli orderId gerekli." });
    const buyer = input.buyer && typeof input.buyer === "object" ? input.buyer : {};
    const required = ["name", "surname", "email", "identityNumber", "gsmNumber", "registrationAddress", "city", "country", "zipCode"];
    if (required.some(key => typeof buyer[key] !== "string" || !buyer[key].trim())) {
      return send(res, 400, { error: "Ödeme için alıcı adı, soyadı, e-posta, kimlik numarası, telefon ve fatura adresi alanları gerekli." });
    }
    const clientIp = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    const found = await pool.query(
      `SELECT o.id, o.total_minor, o.currency, o.status, o.provider_order_id,
              p.id AS product_id, p.name AS product_name, b.name AS business_name
       FROM orders o JOIN products p ON p.id = o.product_id
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1 AND p.status = 'published'
         AND b.status = 'selling' AND b.legal_status = 'registered'`,
      [orderId]
    );
    const order = found.rows[0];
    if (!order) return send(res, 404, { error: "Ödeme yapılabilir sipariş bulunamadı." });
    if (order.status !== "pending" || order.provider_order_id) return send(res, 409, { error: "Sipariş zaten işleme alınmış veya ödeme başlatılmış." });
    if (order.currency !== "TRY") return send(res, 400, { error: "Şimdilik yalnızca TRY ödemeleri destekleniyor." });
    const price = (Number(order.total_minor) / 100).toFixed(2);
    const conversationId = order.id;
    const payload = {
      locale: "tr",
      conversationId,
      price,
      paidPrice: price,
      currency: "TRY",
      basketId: order.id,
      paymentGroup: "PRODUCT",
      callbackUrl: settings.callbackUrl,
      enabledInstallments: [1],
      buyer: {
        id: order.id,
        name: buyer.name.trim(),
        surname: buyer.surname.trim(),
        identityNumber: buyer.identityNumber.trim(),
        email: buyer.email.trim(),
        gsmNumber: buyer.gsmNumber.trim(),
        registrationDate: new Date().toISOString().slice(0, 19).replace("T", " "),
        lastLoginDate: new Date().toISOString().slice(0, 19).replace("T", " "),
        registrationAddress: buyer.registrationAddress.trim(),
        city: buyer.city.trim(),
        country: buyer.country.trim(),
        zipCode: buyer.zipCode.trim(),
        ip: clientIp || "127.0.0.1",
      },
      billingAddress: {
        address: buyer.registrationAddress.trim(),
        zipCode: buyer.zipCode.trim(),
        contactName: `${buyer.name.trim()} ${buyer.surname.trim()}`,
        city: buyer.city.trim(),
        country: buyer.country.trim(),
      },
      basketItems: [{
        id: order.product_id,
        name: order.product_name,
        category1: "Dijital Hizmet",
        itemType: "VIRTUAL",
        price,
      }],
    };
    try {
      const result = await iyzicoRequest({ ...settings, path: INIT_PATH, payload });
      if (!result.token || (!result.paymentPageUrl && !result.checkoutFormContent)) {
        return send(res, 502, { error: "iyzico ödeme oturumu oluşturdu ancak yönlendirme bilgisi dönmedi." });
      }
      const updated = await pool.query(
        "UPDATE orders SET provider_order_id = $2 WHERE id = $1 AND status = 'pending' AND provider_order_id IS NULL RETURNING id",
        [order.id, result.token]
      );
      if (!updated.rows[0]) return send(res, 409, { error: "Sipariş ödeme oturumu kaydedilemedi; yeni ödeme başlatılmadı." });
      return send(res, 200, {
        ok: true,
        provider: "iyzico",
        paymentPageUrl: result.paymentPageUrl || null,
        checkoutFormContent: result.checkoutFormContent || null,
        token: result.token,
      });
    } catch (error) {
      console.error("iyzico checkout initialization failed:", error.providerCode || error.message);
      return send(res, 502, { error: "iyzico ödeme oturumu başlatılamadı. Sağlayıcı ayarlarını ve sunucu kayıtlarını kontrol edin." });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/payments/iyzico/callback") {
    const settings = config(env);
    if (!settings) {
      res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(callbackPage("Ödeme sonucu şu anda doğrulanamıyor."));
    }
    try {
      const form = await readForm(req);
      const token = String(form.get("token") || "");
      if (!token || token.length > 256) throw new Error("Missing callback token");
      const orderResult = await pool.query(
        "SELECT id, business_id, total_minor, currency, status FROM orders WHERE provider_order_id = $1",
        [token]
      );
      const order = orderResult.rows[0];
      if (!order) throw new Error("Unknown payment token");
      const result = await iyzicoRequest({
        ...settings,
        path: RETRIEVE_PATH,
        payload: { locale: "tr", conversationId: order.id, token },
      });
      const paidMinor = amountToMinor(result.paidPrice);
      const listedMinor = amountToMinor(result.price);
      const isPaid = result.paymentStatus === "SUCCESS"
        && result.status === "success"
        && Number(result.fraudStatus) === 1
        && paidMinor === Number(order.total_minor)
        && listedMinor === Number(order.total_minor)
        && result.currency === order.currency
        && Boolean(result.paymentId);
      if (isPaid) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const locked = await client.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [order.id]);
          if (!locked.rows[0]) throw new Error("Order disappeared during payment verification");
          await client.query(
            `INSERT INTO payment_events
             (order_id, provider, provider_event_id, event_type, amount_minor, currency, verified, raw_event)
             VALUES ($1, 'iyzico', $2, 'payment.success', $3, $4, true, $5::jsonb)
             ON CONFLICT (provider, provider_event_id) DO NOTHING`,
            [order.id, String(result.paymentId), paidMinor, result.currency, JSON.stringify({
              paymentId: result.paymentId, paymentStatus: result.paymentStatus,
              fraudStatus: result.fraudStatus, paidPrice: result.paidPrice,
              price: result.price, currency: result.currency, token,
            })]
          );
          if (locked.rows[0].status === "pending") {
            await client.query(
              "UPDATE orders SET status = 'paid' WHERE id = $1 AND status = 'pending'",
              [order.id]
            );
            await client.query(
              "INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'provider', 'iyzico', 'payment.verified', $2::jsonb)",
              [order.business_id, JSON.stringify({ orderId: order.id, paymentId: result.paymentId, amountMinor: paidMinor })]
            );
          }
          await client.query(
            `INSERT INTO ledger_entries
             (business_id, order_id, entry_type, amount_minor, currency, source, external_reference, description)
             VALUES ($1, $2, 'revenue', $3, $4, 'verified_payment', $5, 'Verified gross customer payment')
             ON CONFLICT (order_id) WHERE order_id IS NOT NULL AND entry_type = 'revenue' AND source = 'verified_payment' DO NOTHING`,
            [order.business_id, order.id, paidMinor, result.currency, String(result.paymentId)]
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      } else {
        const failedMinor = paidMinor ?? Number(order.total_minor);
        await pool.query(
          `INSERT INTO payment_events
           (order_id, provider, provider_event_id, event_type, amount_minor, currency, verified, raw_event)
           VALUES ($1, 'iyzico', $2, 'payment.not_confirmed', $3, $4, false, $5::jsonb)
           ON CONFLICT (provider, provider_event_id) DO NOTHING`,
          [order.id, `unconfirmed:${token}`, failedMinor, order.currency, JSON.stringify({
            paymentStatus: result.paymentStatus || null,
            fraudStatus: result.fraudStatus ?? null,
            token,
          })]
        );
      }
      res.writeHead(303, { location: `/payment-result?status=${isPaid ? "success" : "pending"}`, "cache-control": "no-store" });
      return res.end();
    } catch (error) {
      console.error("iyzico callback verification failed:", error.message);
      res.writeHead(303, { location: "/payment-result?status=unverified", "cache-control": "no-store" });
      return res.end();
    }
  }
  return false;
}
