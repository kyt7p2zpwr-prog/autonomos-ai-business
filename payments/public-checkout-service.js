const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function getPublicCheckoutCatalog({ pool, enabled, privacyNoticeVersion = null }) {
  if (!enabled) return { status: 200, body: { enabled: false, products: [] } };
  const result = await pool.query(
    `SELECT p.id, p.name, p.description, p.price_minor, p.currency
     FROM products p JOIN businesses b ON b.id = p.business_id
     WHERE p.status = 'published' AND b.status = 'selling'
     ORDER BY p.created_at DESC`
  );
  return {
    status: 200,
    body: {
      enabled: true,
      privacyNoticeVersion,
      products: result.rows.map(row => ({
        id: row.id, name: row.name, description: row.description,
        priceMinor: Number(row.price_minor), currency: row.currency
      }))
    }
  };
}

export async function createPublicCheckoutOrder({
  pool, productId, quantity, idempotencyKey, termsAccepted, privacyNoticeVersion, expectedPrivacyNoticeVersion
}) {
  if (!uuidPattern.test(String(productId || ""))) return { status: 400, body: { error: "Geçerli ürün gerekli." } };
  if (!uuidPattern.test(String(idempotencyKey || ""))) return { status: 400, body: { error: "Geçerli sipariş istek anahtarı gerekli." } };
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) return { status: 400, body: { error: "Adet 1-10 arasında olmalı." } };
  if (termsAccepted !== true || !expectedPrivacyNoticeVersion || privacyNoticeVersion !== expectedPrivacyNoticeVersion) {
    return { status: 400, body: { error: "Güncel ön bilgilendirme ve sözleşme kabulü gerekli." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const priorResult = await client.query(
      "SELECT id, product_id, quantity, total_minor, currency, status, created_at FROM orders WHERE idempotency_key = $1 FOR UPDATE",
      [idempotencyKey]
    );
    if (priorResult.rows[0]) {
      const prior = priorResult.rows[0];
      if (String(prior.product_id) !== String(productId) || Number(prior.quantity) !== quantity) {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "Sipariş istek anahtarı farklı bir sipariş için daha önce kullanılmış." } };
      }
      await client.query("COMMIT");
      return { status: 200, body: { ok: true, order: prior, reused: true } };
    }
    const result = await client.query(
      `SELECT p.id, p.business_id, p.name, p.price_minor, p.currency, b.workspace_id
       FROM products p JOIN businesses b ON b.id = p.business_id
       WHERE p.id = $1 AND p.status = 'published' AND b.status = 'selling'
       FOR SHARE`,
      [productId]
    );
    const product = result.rows[0];
    if (!product) {
      await client.query("ROLLBACK");
      return { status: 404, body: { error: "Satışa açık ürün bulunamadı." } };
    }
    const unitPrice = Number(product.price_minor);
    const totalMinor = unitPrice * quantity;
    if (!Number.isSafeInteger(unitPrice) || unitPrice <= 0 || !Number.isSafeInteger(totalMinor)) {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Ürün fiyatı geçerli değil." } };
    }
    const orderResult = await client.query(
      "INSERT INTO orders (business_id, product_id, quantity, total_minor, currency, idempotency_key) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id, product_id, quantity, total_minor, currency, status, created_at",
      [product.business_id, product.id, quantity, totalMinor, product.currency, idempotencyKey]
    );
    let order = orderResult.rows[0];
    if (!order) {
      const duplicate = await client.query(
        "SELECT id, product_id, quantity, total_minor, currency, status, created_at FROM orders WHERE idempotency_key = $1 FOR UPDATE",
        [idempotencyKey]
      );
      order = duplicate.rows[0];
      if (!order || String(order.product_id) !== String(product.id) || Number(order.quantity) !== quantity) {
        await client.query("ROLLBACK");
        return { status: 409, body: { error: "Sipariş isteği çakıştı; lütfen yeniden deneyin." } };
      }
      await client.query("COMMIT");
      return { status: 200, body: { ok: true, order, reused: true } };
    }
    await client.query(
      "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1, $2, 'user', 'public_checkout.order_created', $3::jsonb)",
      [product.workspace_id, product.business_id, JSON.stringify({
        orderId: order.id, productId: product.id, quantity, totalMinor,
        currency: product.currency, privacyNoticeVersion
      })]
    );
    await client.query("COMMIT");
    return { status: 201, body: { ok: true, order, product: { id: product.id, name: product.name } } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
