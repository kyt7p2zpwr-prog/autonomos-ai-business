import { isIP } from "node:net";
import { isManualTransferConfigured } from "./manual-transfer.js";
import { isPaytrConfigured } from "./paytr.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);

function policies(env) {
  const privacyUrl = env.PUBLIC_PRIVACY_NOTICE_URL || "";
  const privacyVersion = env.PUBLIC_PRIVACY_NOTICE_VERSION || "";
  const termsUrl = env.PUBLIC_TERMS_URL || "";
  const termsVersion = env.PUBLIC_TERMS_VERSION || "";
  const refundUrl = env.PUBLIC_REFUND_POLICY_URL || "";
  if (![privacyUrl, termsUrl, refundUrl].every(value => /^https:\/\//i.test(value))
      || !privacyVersion || !termsVersion) return null;
  return { privacyUrl, privacyVersion, termsUrl, termsVersion, refundUrl };
}

async function readForm(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_000) throw new Error("Checkout form too large");
  }
  return new URLSearchParams(raw);
}

function html(res, title, content, status = 200, frame = false) {
  const frameSrc = frame ? " https://www.paytr.com" : "";
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src${frameSrc}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  return res.end(`<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · JARVIS</title><style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:24px;background:#101116;color:#f5f1e8;font:16px system-ui,sans-serif}.card{width:min(100%,760px);margin:4vh auto;padding:30px;border:1px solid #37343a;border-radius:18px;background:#191a21}.brand{color:#d9b979;letter-spacing:.14em;font-weight:800}h1{font-size:clamp(25px,5vw,36px);margin:24px 0 8px}.muted{color:#b7ad9b}.description{line-height:1.7;white-space:pre-wrap;margin:20px 0}.price{font-size:28px;color:#e4c98e;font-weight:800;margin:20px 0}.notice{margin:18px 0;padding:14px;border-left:3px solid #d9b979;background:#25232a;color:#ddd4c4;line-height:1.5;font-size:14px}form{border-top:1px solid #393640;margin-top:24px;padding-top:22px;display:grid;gap:12px}label{display:grid;gap:6px;color:#ddd4c4}input{width:100%;padding:12px;border:1px solid #4a4650;border-radius:8px;background:#101116;color:#fff;font:inherit}input[type=checkbox]{width:auto}button{padding:14px;border:0;border-radius:8px;background:#d9b979;color:#17130d;font-weight:800;font:inherit;cursor:pointer}.method{padding:16px;border:1px solid #393640;border-radius:12px;margin:12px 0}.method h2{font-size:18px}.links a{color:#e4c98e;margin-right:12px}.small{font-size:13px;color:#b7ad9b;line-height:1.5}iframe{width:100%;height:780px;border:0;background:#fff;border-radius:10px}</style></head><body><main class="card"><div class="brand">JARVIS! · GÜVENLİ SİPARİŞ</div>${content}</main></body></html>`);
}

async function findProduct(pool, productId) {
  const result = await pool.query(
    `SELECT p.id, p.business_id, p.name, p.description, p.price_minor, p.currency,
            p.status AS product_status, b.name AS business_name, b.status AS business_status,
            b.legal_status, b.workspace_id
     FROM products p JOIN businesses b ON b.id = p.business_id
     WHERE p.id = $1 AND p.status = 'published'`,
    [productId],
  );
  return result.rows[0] || null;
}

function checkoutMethods(env) {
  return [
    ...(isManualTransferConfigured(env) ? ["manual_transfer"] : []),
    ...(isPaytrConfigured(env) ? ["paytr"] : []),
  ];
}

async function handleOrderStatus({ req, res, url, pool, send }) {
  const match = url.pathname.match(/^\/order\/([0-9a-f-]{36})$/i);
  if (!match) return false;
  if (req.method !== "GET") return send(res, 405, { error: "Method not allowed." });
  const orderId = match[1];
  if (!UUID.test(orderId)) return send(res, 404, { error: "Sipariş bulunamadı." });
  const result = await pool.query(
    `SELECT o.id, o.status, o.total_minor, o.currency, o.quantity, o.created_at,
            p.name AS product_name, b.name AS business_name
     FROM orders o JOIN products p ON p.id = o.product_id
     JOIN businesses b ON b.id = o.business_id
     WHERE o.id = $1`,
    [orderId],
  );
  const order = result.rows[0];
  if (!order) return html(res, "Sipariş bulunamadı", "<h1>Sipariş bulunamadı</h1>", 404);
  const statuses = {
    pending: ["Ödeme bekleniyor", "Ödeme sağlayıcısı veya banka doğrulaması henüz tamamlanmadı."],
    paid: ["Ödeme alındı", "Ödeme doğrulandı. Sipariş teslimat sürecine alınabilir."],
    fulfilled: ["Teslim edildi", "Sipariş tamamlandı."],
    refunded: ["İade edildi", "Sipariş için iade kaydı oluşturuldu."],
    cancelled: ["İptal edildi", "Sipariş iptal edildi."],
    failed: ["Ödeme başarısız", "Ödeme tamamlanmadı. İşletme ile iletişime geçebilirsiniz."],
  };
  const [label, explanation] = statuses[order.status] || ["Durum kontrol ediliyor", "Sipariş durumu doğrulanıyor."];
  const amount = (Number(order.total_minor) / 100).toLocaleString("tr-TR", {
    style: "currency", currency: order.currency || "TRY",
  });
  return html(
    res, "Sipariş durumu",
    `<h1>${escapeHtml(label)}</h1><p class="muted">${escapeHtml(order.business_name)}</p><p><strong>Sipariş:</strong> ${escapeHtml(order.id)}</p><p><strong>Ürün:</strong> ${escapeHtml(order.product_name)}</p><p><strong>Adet:</strong> ${escapeHtml(order.quantity)}</p><p class="price">${escapeHtml(amount)}</p><p class="notice">${escapeHtml(explanation)}</p>`,
  );
}

export async function handlePublicStorefront({
  req, res, url, pool, send, paymentProviders, rateLimit, sameOrigin, env = process.env,
}) {
  const orderHandled = await handleOrderStatus({ req, res, url, pool, send });
  if (orderHandled !== false) return orderHandled;
  const match = url.pathname.match(/^\/store\/([0-9a-f-]{36})(?:\/checkout)?$/i);
  if (!match) return false;
  const productId = match[1];
  if (!UUID.test(productId)) return send(res, 404, { error: "Ürün bulunamadı." });
  if (!pool) return send(res, 503, { error: "Ürün kataloğu şu anda kullanılamıyor." });

  const isCheckout = url.pathname.endsWith("/checkout");
  if (req.method !== "GET" && !(req.method === "POST" && isCheckout)) {
    return send(res, 405, { error: "Method not allowed." });
  }

  if (isCheckout) {
    if (!sameOrigin(req)) return send(res, 403, { error: "Sipariş yalnızca mağazanın kendi sayfasından başlatılabilir." });
    if (!rateLimit(req)) return send(res, 429, { error: "Çok fazla sipariş denemesi yapıldı. Biraz sonra tekrar deneyin." });

    const form = await readForm(req);
    const policy = policies(env);
    if (!policy) return html(res, "Satın alma kapalı", "<h1>Satın alma şu anda kapalı</h1><p class='notice'>Gizlilik bildirimi, satış koşulları ve iade politikası yapılandırılmadan sipariş alınamaz.</p>", 503);
    if (form.get("privacyAccepted") !== "on" || form.get("termsAccepted") !== "on") return html(res, "Onay gerekli", "<h1>Onay gerekli</h1><p class='notice'>Gizlilik bildirimi ve satış/iade koşulları için ayrı onay vermelisiniz.</p>", 400);

    const providerId = String(form.get("provider") || "");
    if (!checkoutMethods(env).includes(providerId)) {
      return html(res, "Ödeme yöntemi kullanılamıyor", "<h1>Ödeme yöntemi kullanılamıyor</h1><p class='notice'>Seçilen ödeme yöntemi şu anda yapılandırılmamış.</p>", 503);
    }

    const name = String(form.get("name") || "").trim().slice(0, 120);
    const email = String(form.get("email") || "").trim().toLowerCase();
    const phone = String(form.get("phone") || "").trim().slice(0, 20);
    const address = String(form.get("address") || "").trim().slice(0, 400);
    const quantity = Number(form.get("quantity") || "1");
    if (name.length < 2 || email.length > 254 || !EMAIL.test(email)) {
      return html(res, "Bilgileri kontrol edin", "<h1>Bilgileri kontrol edin</h1><p class='notice'>Geçerli ad ve e-posta adresi gerekli.</p>", 400);
    }
    if (providerId === "paytr" && (!phone || !address)) {
      return html(res, "Bilgileri kontrol edin", "<h1>Bilgileri kontrol edin</h1><p class='notice'>PayTR ödemesi için telefon ve adres alanları gerekli.</p>", 400);
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20) {
      return html(res, "Adet geçersiz", "<h1>Adet geçersiz</h1><p class='notice'>Adet 1-20 arasında tam sayı olmalı.</p>", 400);
    }

    const product = await findProduct(pool, productId);
    if (!product) return html(res, "Ürün bulunamadı", "<h1>Ürün bulunamadı</h1>", 404);
    if (product.business_status !== "selling" || product.legal_status !== "registered") {
      return html(res, "Satışa hazır değil", "<h1>Satış henüz açık değil</h1><p class='notice'>İşletmenin yasal kaydı ve satış durumu doğrulanmadan sipariş alınamaz.</p>", 409);
    }

    const unitPrice = Number(product.price_minor);
    const totalMinor = unitPrice * quantity;
    if (!Number.isSafeInteger(unitPrice) || unitPrice <= 0 || !Number.isSafeInteger(totalMinor)) {
      return html(res, "Fiyat geçersiz", "<h1>Ürün fiyatı geçersiz</h1>", 409);
    }
    if (providerId === "paytr" && product.currency !== "TRY") {
      return html(res, "Para birimi desteklenmiyor", "<h1>PayTR şu anda yalnızca TRY siparişleri için etkinleştirildi.</h1>", 409);
    }

    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim().replace(/^::ffff:/, "");
    const remote = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
    const customerIp = forwarded && isIP(forwarded) ? forwarded : remote;
    if (providerId === "paytr" && !isIP(customerIp)) {
      return html(res, "Ödeme başlatılamadı", "<h1>Müşteri bağlantı adresi doğrulanamadı</h1>", 400);
    }

    const client = await pool.connect();
    let order;
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        `SELECT p.price_minor, p.currency, p.status, b.status AS business_status, b.legal_status
         FROM products p JOIN businesses b ON b.id = p.business_id
         WHERE p.id = $1 AND p.business_id = $2 FOR SHARE`,
        [productId, product.business_id],
      );
      const current = locked.rows[0];
      if (!current || current.status !== "published" || current.business_status !== "selling" || current.legal_status !== "registered") {
        await client.query("ROLLBACK");
        return html(res, "Satış kapalı", "<h1>Ürün veya işletme artık satışa açık değil.</h1>", 409);
      }
      const lockedTotal = Number(current.price_minor) * quantity;
      if (lockedTotal !== totalMinor || current.currency !== product.currency) {
        await client.query("ROLLBACK");
        return html(res, "Fiyat değişti", "<h1>Sipariş tutarı değişti. Sayfayı yenileyip tekrar deneyin.</h1>", 409);
      }

      const customerResult = await client.query(
        `INSERT INTO customers
         (workspace_id, email, display_name, consent_status, consent_at, consent_source, consent_purpose, privacy_notice_version)
         VALUES ($1, $2, $3, 'granted', now(), 'public_storefront', 'order_fulfilment_and_customer_service', $4)
         RETURNING id`,
        [product.workspace_id, email, name, policy.privacyVersion],
      );
      const customerId = customerResult.rows[0].id;
      const created = await client.query(
        `INSERT INTO orders (business_id, customer_id, product_id, quantity, total_minor, currency)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, total_minor, currency`,
        [product.business_id, customerId, productId, quantity, totalMinor, current.currency],
      );
      order = created.rows[0];
      await client.query(
        `INSERT INTO audit_events (workspace_id, business_id, actor_type, actor_id, event_type, details)
         VALUES ($1, $2, 'user', 'public_storefront', 'public_order.created', $3::jsonb)`,
        [product.workspace_id, product.business_id, JSON.stringify({
          orderId: order.id, productId, quantity, totalMinor, currency: current.currency,
          provider: providerId, privacyNoticeVersion: policy.privacyVersion,
          termsVersion: policy.termsVersion, refundPolicyUrl: policy.refundUrl,
          buyerEmail: email,
        })],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const adapter = paymentProviders.get(providerId);
    if (!adapter) return html(res, "Ödeme yöntemi kullanılamıyor", "<h1>Ödeme yöntemi kullanılamıyor</h1>", 503);

    const capture = { status: null, payload: null };
    await adapter.handle({
      req: {
        method: "POST",
        headers: { "x-forwarded-for": customerIp },
        socket: { remoteAddress: customerIp },
      },
      res: {},
      url: new URL(`https://internal.invalid/api/real/payments/${providerId}/checkout`),
      pool,
      send: (_res, status, payload) => {
        capture.status = status;
        capture.payload = payload;
        return true;
      },
      body: async () => ({ orderId: order.id, buyer: { name, email, phone, address } }),
      env,
    });

    if (capture.status !== 200 || !capture.payload?.ok) {
      return html(
        res, "Ödeme başlatılamadı",
        `<h1>Ödeme başlatılamadı</h1><p class="notice">${escapeHtml(capture.payload?.error || "Ödeme oturumu oluşturulamadı. Sipariş ödenmedi.")}</p><p><a href="/store/${productId}">Ürün sayfasına dön</a></p>`,
        capture.status && capture.status < 500 ? capture.status : 502,
      );
    }

    if (providerId === "manual_transfer") {
      const data = capture.payload;
      const formatted = (Number(data.amountMinor) / 100).toLocaleString("tr-TR", { style: "currency", currency: data.currency });
      return html(res, "Havale talimatı", `<h1>Havale talimatı</h1><p class="muted">Sipariş: ${escapeHtml(order.id)}</p><p class="price">${escapeHtml(formatted)}</p><p><strong>Banka:</strong> ${escapeHtml(data.bankName)}</p><p><strong>Hesap sahibi:</strong> ${escapeHtml(data.accountName)}</p><p><strong>IBAN:</strong> ${escapeHtml(data.iban)}</p><p><strong>Açıklama / Referans:</strong> ${escapeHtml(data.reference)}</p><p class="notice">${escapeHtml(data.instruction)}</p><p class="small">Ödeme, banka hareketi işletme yöneticisi tarafından kontrol edilene kadar beklemede kalır.</p><p><a href="/order/${escapeHtml(order.id)}">Sipariş durumunu kontrol et</a></p>`);
    }

    const iframeUrl = String(capture.payload.iframeUrl || "");
    if (providerId === "paytr" && iframeUrl.startsWith("https://www.paytr.com/odeme/guvenli/")) {
      return html(res, "PayTR güvenli ödeme", `<h1>Güvenli ödeme</h1><p class="muted">Sipariş: ${escapeHtml(order.id)}</p><iframe title="PayTR güvenli ödeme" src="${escapeHtml(iframeUrl)}" allow="payment"></iframe><p class="small">Ödeme sonucu PayTR sunucu bildirimiyle doğrulanır. Bu sayfaya dönüş tek başına ödeme kanıtı değildir.</p><p><a href="/order/${escapeHtml(order.id)}">Sipariş durumunu kontrol et</a></p>`, 200, true);
    }

    return html(res, "Ödeme başlatılamadı", "<h1>Ödeme yönlendirmesi doğrulanamadı.</h1>", 502);
  }

  const product = await findProduct(pool, productId);
  if (!product) return html(res, "Ürün bulunamadı", "<h1>Ürün bulunamadı veya yayımdan kaldırıldı.</h1>", 404);
  const price = (Number(product.price_minor) / 100).toLocaleString("tr-TR", {
    style: "currency", currency: product.currency || "TRY",
  });
  const policy = policies(env);
  const saleReady = product.business_status === "selling" && product.legal_status === "registered";
  const methods = checkoutMethods(env);

  let checkout = "<div class='notice'>Satın alma şu anda kapalı. İşletme yasal olarak satışa açılmadan, hukuki belgeler tamamlanmadan ve ödeme yöntemi yapılandırılmadan sipariş alınmaz.</div>";
  if (saleReady && policy && methods.length) {
    const links = `<p class="links"><a href="${escapeHtml(policy.privacyUrl)}" target="_blank" rel="noopener">Gizlilik bildirimi</a><a href="${escapeHtml(policy.termsUrl)}" target="_blank" rel="noopener">Satış koşulları</a><a href="${escapeHtml(policy.refundUrl)}" target="_blank" rel="noopener">İade politikası</a></p>`;
    const common = `<label>Ad soyad<input name="name" autocomplete="name" required maxlength="120"></label><label>E-posta<input name="email" type="email" autocomplete="email" required maxlength="254"></label><label>Adet<input name="quantity" type="number" min="1" max="20" value="1" required></label><label><span><input type="checkbox" name="privacyAccepted" required> Gizlilik bildirimini okudum.</span></label><label><span><input type="checkbox" name="termsAccepted" required> Satış koşullarını ve iade politikasını kabul ediyorum.</span></label>${links}`;
    const transfer = methods.includes("manual_transfer")
      ? `<section class="method"><h2>Banka havalesi</h2><form method="post" action="/store/${productId}/checkout"><input type="hidden" name="provider" value="manual_transfer">${common}<button type="submit">Havale talimatı oluştur</button></form></section>`
      : "";
    const card = methods.includes("paytr")
      ? `<section class="method"><h2>Kart ile ödeme · PayTR</h2><form method="post" action="/store/${productId}/checkout"><input type="hidden" name="provider" value="paytr">${common}<label>Telefon<input name="phone" type="tel" autocomplete="tel" required maxlength="20"></label><label>Adres<input name="address" autocomplete="street-address" required maxlength="400"></label><button type="submit">Güvenli ödeme sayfasına geç</button></form></section>`
      : "";
    checkout = transfer + card;
  } else if (saleReady && !policy) {
    checkout = "<div class='notice'>Gizlilik bildirimi, satış koşulları ve iade politikası URL/sürümleri yapılandırılmadan sipariş formu açılmaz.</div>";
  } else if (saleReady && !methods.length) {
    checkout = "<div class='notice'>Henüz etkin bir ödeme yöntemi yapılandırılmadı.</div>";
  }

  return html(
    res, product.name,
    `<h1>${escapeHtml(product.name)}</h1><div class="muted">${escapeHtml(product.business_name)}</div><p class="description">${escapeHtml(product.description)}</p><div class="price">${escapeHtml(price)}</div>${checkout}`,
  );
}
