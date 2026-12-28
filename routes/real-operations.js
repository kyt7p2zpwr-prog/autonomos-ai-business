const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function handleRealOperations({ req, res, url, pool, send, body }) {
  if (req.method === "GET" && url.pathname === "/api/real/agents") {
    const businessId = url.searchParams.get("businessId") || "";
    if (!uuidPattern.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
    const result = await pool.query(
      "SELECT id, business_id, role, status, policy, created_at FROM agents WHERE business_id = $1 ORDER BY created_at ASC",
      [businessId]
    );
    return send(res, 200, { ok: true, agents: result.rows });
  }

  if (req.method === "GET" && url.pathname === "/api/real/customers") {
    const workspaceId = url.searchParams.get("workspaceId") || "";
    if (!uuidPattern.test(workspaceId)) return send(res, 400, { error: "Geçerli workspaceId gerekli." });
    const result = await pool.query(
      "SELECT id, workspace_id, email, display_name, consent_status, created_at FROM customers WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 200",
      [workspaceId]
    );
    return send(res, 200, { ok: true, customers: result.rows });
  }

  if (req.method === "POST" && url.pathname === "/api/real/customers") {
    const input = await body(req);
    const workspaceId = String(input.workspaceId || "");
    const displayName = typeof input.displayName === "string" ? input.displayName.trim().slice(0, 120) : null;
    const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : null;
    if (!uuidPattern.test(workspaceId)) return send(res, 400, { error: "Geçerli workspaceId gerekli." });
    if (email && (email.length > 254 || !emailPattern.test(email))) return send(res, 400, { error: "Geçerli e-posta adresi gerekli." });
    if (!displayName && !email) return send(res, 400, { error: "Müşteri adı veya e-posta adresi gerekli." });
    const consentSource = typeof input.consentSource === "string" ? input.consentSource.trim().slice(0, 120) : "";
    const consentPurpose = typeof input.consentPurpose === "string" ? input.consentPurpose.trim().slice(0, 500) : "";
    const noticeVersion = typeof input.privacyNoticeVersion === "string" ? input.privacyNoticeVersion.trim().slice(0, 40) : "";
    if (input.consent !== true || !consentSource || !consentPurpose || !noticeVersion) {
      return send(res, 400, { error: "Açık rıza, rıza kaynağı, belirli işleme amacı ve gizlilik bildirimi sürümü zorunlu." });
    }
    const result = await pool.query(
      `INSERT INTO customers
       (workspace_id, email, display_name, consent_status, consent_at, consent_source, consent_purpose, privacy_notice_version)
       VALUES ($1, $2, $3, 'granted', now(), $4, $5, $6)
       RETURNING id, workspace_id, email, display_name, consent_status, consent_at, consent_source, consent_purpose, privacy_notice_version, created_at`,
      [workspaceId, email, displayName, consentSource, consentPurpose, noticeVersion]
    );
    return send(res, 201, { ok: true, customer: result.rows[0] });
  }

  const publishMatch = url.pathname.match(/^\/api\/real\/products\/([0-9a-f-]{36})\/publish$/i);
  if (req.method === "POST" && publishMatch) {
    const productId = publishMatch[1];
    const input = await body(req);
    const businessId = String(input.businessId || "");
    if (!uuidPattern.test(productId) || !uuidPattern.test(businessId)) return send(res, 400, { error: "Geçerli productId ve businessId gerekli." });
    if (input.confirmPublish !== true) return send(res, 400, { error: "Yayımlama için açık yönetici onayı gerekli." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        "SELECT id, business_id, name, description, price_minor, status FROM products WHERE id = $1 AND business_id = $2 FOR UPDATE",
        [productId, businessId]
      );
      const product = found.rows[0];
      if (!product) {
        await client.query("ROLLBACK");
        return send(res, 404, { error: "Ürün bu işletmeye ait değil veya bulunamadı." });
      }
      if (!["draft", "ready"].includes(product.status)) {
        await client.query("ROLLBACK");
        return send(res, 409, { error: "Yalnızca taslak veya hazır ürün yayımlanabilir." });
      }
      if (!product.description || product.description.trim().length < 30 || !Number.isSafeInteger(Number(product.price_minor)) || Number(product.price_minor) <= 0) {
        await client.query("ROLLBACK");
        return send(res, 409, { error: "Yayımlama için en az 30 karakterlik ürün açıklaması ve geçerli pozitif fiyat gerekli." });
      }
      const published = await client.query(
        "UPDATE products SET status = 'published', public_url = $3 WHERE id = $1 AND business_id = $2 RETURNING id, business_id, name, description, price_minor, currency, status, public_url, created_at",
        [productId, businessId, `/store/${productId}`]
      );
      const business = await client.query("SELECT workspace_id FROM businesses WHERE id = $1", [businessId]);
      await client.query(
        "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1, $2, 'user', 'product.published', $3::jsonb)",
        [business.rows[0]?.workspace_id || null, businessId, JSON.stringify({ productId, publicUrl: `/store/${productId}`, explicitConfirmation: true })]
      );
      await client.query("COMMIT");
      return send(res, 200, { ok: true, product: published.rows[0], publicPath: `/store/${productId}`, checkout: { available: false, message: "Ödeme alınamaz; ödeme sağlayıcısı henüz bağlanmadı." } });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const fulfillMatch = url.pathname.match(/^\/api\/real\/orders\/([0-9a-f-]{36})\/fulfill$/i);
  if (req.method === "POST" && fulfillMatch) {
    const orderId = fulfillMatch[1];
    const input = await body(req);
    const deliveryReference = typeof input.deliveryReference === "string" ? input.deliveryReference.trim().slice(0, 1000) : "";
    if (input.confirmDelivered !== true || deliveryReference.length < 4) {
      return send(res, 400, { error: "Teslimatın gerçekten tamamlandığı açıkça onaylanmalı ve teslimat notu veya bağlantısı girilmeli." });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        `SELECT o.id, o.business_id, o.status, b.workspace_id
         FROM orders o JOIN businesses b ON b.id = o.business_id
         WHERE o.id = $1 FOR UPDATE OF o`,
        [orderId],
      );
      const order = found.rows[0];
      if (!order) {
        await client.query("ROLLBACK");
        return send(res, 404, { error: "Sipariş bulunamadı." });
      }
      if (order.status !== "paid") {
        await client.query("ROLLBACK");
        return send(res, 409, { error: "Yalnızca ödemesi doğrulanmış siparişler teslim edildi olarak işaretlenebilir." });
      }
      const updated = await client.query(
        "UPDATE orders SET status = 'fulfilled' WHERE id = $1 AND status = 'paid' RETURNING id, status",
        [orderId],
      );
      if (!updated.rows[0]) {
        await client.query("ROLLBACK");
        return send(res, 409, { error: "Sipariş durumu değişti; teslimat kaydedilmedi." });
      }
      await client.query(
        "INSERT INTO audit_events (workspace_id, business_id, actor_type, actor_id, event_type, details) VALUES ($1, $2, 'user', 'owner', 'order.fulfilled', $3::jsonb)",
        [order.workspace_id, order.business_id, JSON.stringify({ orderId, deliveryReference, explicitConfirmation: true })],
      );
      await client.query("COMMIT");
      return send(res, 200, { ok: true, order: updated.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  if (req.method === "GET" && url.pathname === "/api/real/orders") {
    const businessId = url.searchParams.get("businessId") || "";
    if (!uuidPattern.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
    const result = await pool.query(
      `SELECT o.id, o.business_id, o.customer_id, o.product_id, p.name AS product_name,
              c.display_name AS customer_name, o.quantity, o.total_minor, o.currency,
              o.status, o.provider_order_id, o.created_at
       FROM orders o
       JOIN products p ON p.id = o.product_id
       LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.business_id = $1
       ORDER BY o.created_at DESC LIMIT 200`,
      [businessId]
    );
    return send(res, 200, { ok: true, orders: result.rows });
  }

  if (req.method === "POST" && url.pathname === "/api/real/orders") {
    const input = await body(req);
    const businessId = String(input.businessId || "");
    const productId = String(input.productId || "");
    const customerId = input.customerId ? String(input.customerId) : null;
    const quantity = Number(input.quantity);
    if (!uuidPattern.test(businessId) || !uuidPattern.test(productId)) return send(res, 400, { error: "Geçerli businessId ve productId gerekli." });
    if (customerId && !uuidPattern.test(customerId)) return send(res, 400, { error: "Geçersiz customerId." });
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20) return send(res, 400, { error: "Adet 1-20 arasında tam sayı olmalı." });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const productResult = await client.query(
        `SELECT p.id, p.business_id, p.price_minor, p.currency, p.status, b.workspace_id
         FROM products p JOIN businesses b ON b.id = p.business_id
         WHERE p.id = $1 AND p.business_id = $2 FOR SHARE`,
        [productId, businessId]
      );
      const product = productResult.rows[0];
      if (!product) {
        await client.query("ROLLBACK");
        return send(res, 404, { error: "Ürün bu işletmeye ait değil veya bulunamadı." });
      }
      if (product.status !== "published") {
        await client.query("ROLLBACK");
        return send(res, 409, { error: "Yalnızca yayımlanmış ürünler için sipariş oluşturulabilir." });
      }
      if (!Number.isSafeInteger(Number(product.price_minor)) || Number(product.price_minor) <= 0) {
        await client.query("ROLLBACK");
        return send(res, 409, { error: "Ürün fiyatı geçerli değil." });
      }
      if (customerId) {
        const customerResult = await client.query(
          "SELECT id FROM customers WHERE id = $1 AND workspace_id = $2 AND consent_status = 'granted'",
          [customerId, product.workspace_id]
        );
        if (!customerResult.rows[0]) {
          await client.query("ROLLBACK");
          return send(res, 404, { error: "Müşteri bulunamadı veya müşteri verisi için geçerli rıza yok." });
        }
      }
      const totalMinor = Number(product.price_minor) * quantity;
      if (!Number.isSafeInteger(totalMinor)) {
        await client.query("ROLLBACK");
        return send(res, 400, { error: "Sipariş toplamı güvenli sayı sınırını aşıyor." });
      }
      const orderResult = await client.query(
        "INSERT INTO orders (business_id, customer_id, product_id, quantity, total_minor, currency) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, business_id, customer_id, product_id, quantity, total_minor, currency, status, created_at",
        [businessId, customerId, productId, quantity, totalMinor, product.currency]
      );
      const order = orderResult.rows[0];
      await client.query(
        "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1, $2, 'user', 'order.created', $3::jsonb)",
        [product.workspace_id, businessId, JSON.stringify({ orderId: order.id, productId, quantity, totalMinor, currency: product.currency, paymentStatus: "unpaid" })]
      );
      await client.query("COMMIT");
      return send(res, 201, { ok: true, order, payment: { status: "not_started", message: "Bu sipariş kaydıdır; ödeme alınmamıştır." } });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }


  if (req.method === "GET" && url.pathname === "/api/real/notifications") {
    const businessId = url.searchParams.get("businessId") || "";
    if (!uuidPattern.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
    const [items, count] = await Promise.all([
      pool.query(
        `SELECT n.id, n.business_id, n.order_id, n.event_type, n.title, n.message,
                n.created_at, n.read_at, o.total_minor, o.currency, o.status
         FROM owner_notifications n
         JOIN orders o ON o.id = n.order_id
         WHERE n.business_id = $1
         ORDER BY n.created_at DESC LIMIT 100`,
        [businessId],
      ),
      pool.query("SELECT count(*)::int AS unread_count FROM owner_notifications WHERE business_id = $1 AND read_at IS NULL", [businessId]),
    ]);
    return send(res, 200, { ok: true, notifications: items.rows, unreadCount: count.rows[0]?.unread_count || 0 });
  }

  const notificationReadMatch = url.pathname.match(new RegExp("^/api/real/notifications/([0-9a-f-]{36})/read$", "i"));
  if (req.method === "POST" && notificationReadMatch) {
    const notificationId = notificationReadMatch[1];
    const input = await body(req);
    const businessId = String(input.businessId || "");
    if (!uuidPattern.test(notificationId) || !uuidPattern.test(businessId)) return send(res, 400, { error: "Geçerli bildirim ve işletme kimliği gerekli." });
    const result = await pool.query(
      "UPDATE owner_notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND business_id = $2 RETURNING id, read_at",
      [notificationId, businessId],
    );
    if (!result.rows[0]) return send(res, 404, { error: "Bildirim bulunamadı." });
    return send(res, 200, { ok: true, notification: result.rows[0] });
  }

  if (req.method === "POST" && url.pathname === "/api/real/notifications/read-all") {
    const input = await body(req);
    const businessId = String(input.businessId || "");
    if (!uuidPattern.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
    const result = await pool.query(
      "UPDATE owner_notifications SET read_at = now() WHERE business_id = $1 AND read_at IS NULL RETURNING id",
      [businessId],
    );
    return send(res, 200, { ok: true, markedRead: result.rowCount });
  }

  return false;
}
