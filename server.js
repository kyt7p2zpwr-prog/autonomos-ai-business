import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, timingSafeEqual } from "node:crypto";
import { pool, dbConfigured } from "./db/client.js";
import { createDatabaseReadiness } from "./db/readiness.js";
import { safeEqual, createSessionCookie, validSession, isAuthorizedRequest } from "./auth/session.js";
import { migrateDatabase } from "./db/migrate.js";
import { handleRealOperations } from "./routes/real-operations.js";
import { refreshResearchEvidenceIfStale } from "./research/public-source-service.js";
import { createRealAgentProposal } from "./agents/real-proposal-service.js";
import { listRealAgentProposals, decideRealAgentProposal } from "./agents/proposal-approval-service.js";
import { claimLocalAiJob, completeLocalAiJob, failLocalAiJob, verifyLocalAiLease } from "./ai/local-worker-service.js";
import { startAutonomyRun, listAutonomyTasks, claimAutonomyTask, completeAutonomyTask, failAutonomyTask, pauseAutonomyRun, resumeAutonomyRun } from "./agents/autonomy-engine.js";
import { setAutonomySchedule, runDueAutonomySchedules } from "./agents/autonomy-scheduler.js";
import { initializeIyziCheckout, completeIyziCheckout } from "./payments/iyzico-checkout.js";
import { getPublicCheckoutCatalog, createPublicCheckoutOrder } from "./payments/public-checkout-service.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const modelBase = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const modelName = process.env.AI_MODEL || "gpt-4o-mini";
const apiKey = process.env.AI_API_KEY || "";
const accessToken = process.env.SIM_ACCESS_TOKEN || "";
const aiWorkerToken = process.env.AI_WORKER_TOKEN || "";
const hits = new Map();
const database = createDatabaseReadiness({
  dbConfigured,
  pool,
  migrate: migrateDatabase,
  onError: error => console.error("Database schema initialization failed:", error.message),
});
const ensureDatabaseReady = database.ensureReady;
// Start initialization immediately; failed startup migrations remain retryable on later requests.
void ensureDatabaseReady();
const maxBody = 48_000;

const roles = new Set(["CEO / Strateji", "Ürün ajanı", "Pazarlama ajanı", "Satış ajanı", "Finans ajanı"]);
const systemPrompt = `Sen JARVIS! simülasyonundaki bir şirketin karar ajanısın. Sadece verilen sanal şirket verileriyle çalışırsın. Gerçek dünyada işlem yaptığını iddia etme; dışarıya mesaj gönderme, ödeme yapma, hesap açma veya gerçek para hareketi önerme. Bir ekonomik simülasyonda ölçülü, tutarlı ve uygulanabilir karar ver. Yalnızca geçerli JSON döndür: {"decision":"...","reasoning":"...","action":{"type":"price|marketing|product|strategy","value":number,"note":"..."},"risk":"low|medium|high","kpi":"..."}. marketing value 0-100 sanal birim olmalı; karar ve note içinde uygulanacak miktar tam olarak bu value ile aynı olmalı. Gerçek para harcandığını iddia etme..`;

function send(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(data));
}
async function body(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > maxBody) throw new Error("İstek boyutu sınırı aşıldı.");
  }
  req.rawBody = raw;
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  const parsed = contentType.includes("application/x-www-form-urlencoded")
    ? Object.fromEntries(new URLSearchParams(raw))
    : JSON.parse(raw || "{}");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError("JSON nesnesi gerekli.");
  return parsed;
}
function authorized(req) {
  return isAuthorizedRequest(req, accessToken);
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function rateLimit(req) {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const entry = hits.get(ip) || { start: now, count: 0 };
  if (now - entry.start > 60_000) { entry.start = now; entry.count = 0; }
  entry.count += 1;
  hits.set(ip, entry);
  return entry.count <= 20;
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/api/session") {
      if (!accessToken) return send(res, 503, { error: "Oturum servisi yapılandırılmadı." });
      if (req.headers.origin && !sameOrigin(req)) return send(res, 403, { error: "İzin verilmeyen kaynak." });
      if (!validSession(req.headers.cookie, accessToken)) return send(res, 401, { error: "Yönetici oturumu gerekli." });
      res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return res.end();
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      if (!accessToken) return send(res, 503, { error: "Oturum servisi yapılandırılmadı." });
      if (!sameOrigin(req)) return send(res, 403, { error: "Yalnızca aynı kaynaktan yönetici girişi yapılabilir." });
      const input = await body(req);
      if (!safeEqual(input.accessToken, accessToken)) return send(res, 401, { error: "Yönetici erişim anahtarı geçersiz." });
      res.writeHead(204, { "set-cookie": createSessionCookie(accessToken), "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return res.end();
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      const databaseReady = await ensureDatabaseReady();
      return send(res, 200, {
        ok: true,
        engine: "jarvis-agent-gateway",
        version: "0.1.0",
        aiConfigured: Boolean(apiKey),
        accessConfigured: Boolean(accessToken),
        localWorkerConfigured: Boolean(aiWorkerToken),
        databaseConfigured: dbConfigured,
        databaseReady,
        model: apiKey ? modelName : null,
      });
    }
    if (req.method === "GET" && url.pathname === "/api/real/status") {
      if (!dbConfigured || !pool) return send(res, 200, { ok: true, databaseConfigured: false, databaseConnected: false, mode: "not_configured" });
      if (!await ensureDatabaseReady()) return send(res, 503, { ok: false, databaseConfigured: true, databaseConnected: false, mode: "migration_failed" });
      try {
        await pool.query("SELECT 1");
        return send(res, 200, { ok: true, databaseConfigured: true, databaseConnected: true, mode: "postgresql" });
      } catch {
        return send(res, 503, { ok: false, databaseConfigured: true, databaseConnected: false, mode: "unavailable" });
      }
    }
    if (req.method === "GET" && /^\/store\/[0-9a-f-]{36}$/i.test(url.pathname)) {
      const productId = url.pathname.slice("/store/".length);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(productId)) return send(res, 404, { error: "Ürün bulunamadı." });
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Ürün kataloğu şu anda kullanılamıyor." });
      const result = await pool.query(
        `SELECT p.id, p.name, p.description, p.price_minor, p.currency, p.created_at,
                b.name AS business_name
         FROM products p JOIN businesses b ON b.id = p.business_id
         WHERE p.id = $1 AND p.status = 'published'`,
        [productId]
      );
      if (!result.rows[0]) return send(res, 404, { error: "Ürün bulunamadı veya yayımdan kaldırıldı." });
      const product = result.rows[0];
      const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
      })[char]);
      const price = (Number(product.price_minor) / 100).toLocaleString("tr-TR", {
        style: "currency", currency: product.currency || "TRY"
      });
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff"
      });
      return res.end(`<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(product.name)} · JARVIS</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#101116;color:#f5f1e8;font:16px system-ui,sans-serif}.card{width:min(100%,680px);padding:32px;border:1px solid #37343a;border-radius:18px;background:#191a21}.brand{color:#d9b979;letter-spacing:.14em;font-weight:800}h1{font-size:clamp(25px,5vw,38px);margin:28px 0 8px}.business{color:#b7ad9b}.description{line-height:1.7;white-space:pre-wrap;margin:24px 0}.price{font-size:30px;color:#e4c98e;font-weight:800}.notice{margin-top:24px;padding:14px;border-left:3px solid #d9b979;background:#25232a;color:#ddd4c4;line-height:1.5;font-size:14px}
</style></head><body><main class="card"><div class="brand">JARVIS! · ÜRÜN</div><h1>${escapeHtml(product.name)}</h1><div class="business">${escapeHtml(product.business_name)}</div><p class="description">${escapeHtml(product.description)}</p><div class="price">${escapeHtml(price)}</div><div class="notice">Bu ürün sayfası yayındadır. Güvenli ödeme altyapısı henüz bağlanmadığı için şu anda satın alma veya ödeme alınması mümkün değildir.</div></main></body></html>`);
    }
    if (url.pathname.startsWith("/api/worker/autonomy/")) {
      const bearer = req.headers.authorization || "";
      if (!aiWorkerToken || !safeEqual(bearer, `Bearer ${aiWorkerToken}`)) return send(res, 401, { error: "Autonomy worker authentication failed." });
      if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Database is not ready." });
      if (!rateLimit(req)) return send(res, 429, { error: "Worker rate limit reached." });
      const input = await body(req);
      if (url.pathname === "/api/worker/autonomy/heartbeat") {
        const workerId = String(input.workerId || "");
        if (!/^[a-zA-Z0-9._-]{3,80}$/.test(workerId)) return send(res, 400, { error: "Valid workerId required." });
        const model = String(input.model || "unknown").slice(0, 100);
        const workerVersion = String(input.version || "unknown").slice(0, 40);
        const result = await pool.query(
          `INSERT INTO autonomy_workers (worker_id, status, model, worker_version, last_seen_at, updated_at)
           VALUES ($1, 'online', $2, $3, now(), now())
           ON CONFLICT (worker_id) DO UPDATE SET status = 'online', model = EXCLUDED.model,
             worker_version = EXCLUDED.worker_version, last_seen_at = now(), updated_at = now()
           RETURNING worker_id, status, model, worker_version, last_seen_at`,
          [workerId, model, workerVersion],
        );
        return send(res, 200, { ok: true, worker: result.rows[0] });
      }
      if (url.pathname === "/api/worker/autonomy/next") {
        const result = await claimAutonomyTask({ pool, workerId: input.workerId });
        return send(res, result.status, result.body);
      }
      if (url.pathname === "/api/worker/autonomy/complete") {
        const result = await completeAutonomyTask({ pool, taskId: input.taskId, leaseToken: input.leaseToken, result: input.result });
        return send(res, result.status, result.body);
      }
      if (url.pathname === "/api/worker/autonomy/fail") {
        const result = await failAutonomyTask({ pool, taskId: input.taskId, leaseToken: input.leaseToken, error: input.error });
        return send(res, result.status, result.body);
      }
      return send(res, 404, { error: "Autonomy worker endpoint not found." });
    }
    if (url.pathname.startsWith("/api/worker/")) {
      const bearer = req.headers.authorization || "";
      if (!aiWorkerToken || !safeEqual(bearer, `Bearer ${aiWorkerToken}`)) return send(res, 401, { error: "Local AI worker authentication failed." });
      if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Database is not ready." });
      if (!rateLimit(req)) return send(res, 429, { error: "Worker rate limit reached." });
      const input = await body(req);
      if (url.pathname === "/api/worker/next") {
        const result = await claimLocalAiJob({ pool, workerId: input.workerId });
        return send(res, result.status, result.body);
      }
      if (url.pathname === "/api/worker/complete") {
        const businessId = String(input.businessId || "");
        const jobId = String(input.jobId || "");
        const leaseToken = String(input.leaseToken || "");
        const content = input.result?.content;
        const model = input.result?.model || "local-ollama";
        const lease = await verifyLocalAiLease({ pool, jobId, leaseToken });
        if (!lease || lease.business_id !== businessId) return send(res, 409, { error: "Worker lease is invalid, expired, or belongs to another business." });
        const result = await createRealAgentProposal({
          pool,
          businessId,
          brief: "Generate the proposal from the queued, server-authored task context.",
          env: { ...process.env, AI_WORKER_TOKEN: "" },
          idempotencyKey: jobId,
          inference: async () => ({ model, content }),
        });
        if (result.status !== 201) {
          await failLocalAiJob({ pool, jobId, leaseToken, error: result.body?.error || "proposal_validation_failed" });
          return send(res, result.status, result.body);
        }
        const completed = await completeLocalAiJob({ pool, jobId, leaseToken, result: { content, model } });
        if (completed.status !== 200) return send(res, completed.status, completed.body);
        return send(res, 200, {
          ok: true,
          job: completed.body,
          proposal: result.body.proposal,
          execution: { performed: false, requiresAdministratorApproval: true },
        });
      }
      if (url.pathname === "/api/worker/fail") {
        const result = await failLocalAiJob({ pool, jobId: input.jobId, leaseToken: input.leaseToken, error: input.error });
        return send(res, result.status, result.body);
      }
      return send(res, 404, { error: "Worker endpoint not found." });
    }
    if (req.method === "GET" && url.pathname === "/api/checkout/catalog") {
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Ürün kataloğu şu anda kullanılamıyor." });
      const enabled = process.env.PUBLIC_CHECKOUT_ENABLED === "true" && process.env.IYZICO_CHECKOUT_ENABLED === "true";
      const result = await getPublicCheckoutCatalog({ pool, enabled, privacyNoticeVersion: process.env.PUBLIC_PRIVACY_NOTICE_VERSION || null });
      return send(res, result.status, result.body);
    }
    if (req.method === "POST" && url.pathname === "/api/checkout/orders") {
      if (process.env.PUBLIC_CHECKOUT_ENABLED !== "true" || process.env.IYZICO_CHECKOUT_ENABLED !== "true") return send(res, 503, { error: "JARVIS çevrimiçi satış henüz etkinleştirilmedi." });
      if (!sameOrigin(req)) return send(res, 403, { error: "Sipariş yalnızca JARVIS sitesinden oluşturulabilir." });
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Sipariş veritabanı şu anda kullanılamıyor." });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
      const input = await body(req);
      const result = await createPublicCheckoutOrder({
        pool, productId: input.productId, quantity: Number(input.quantity), idempotencyKey: input.idempotencyKey,
        termsAccepted: input.termsAccepted, privacyNoticeVersion: input.privacyNoticeVersion,
        expectedPrivacyNoticeVersion: process.env.PUBLIC_PRIVACY_NOTICE_VERSION || null
      });
      return send(res, result.status, result.body);
    }
    if (req.method === "POST" && url.pathname === "/api/checkout/iyzico/initialize") {
      if (!sameOrigin(req)) return send(res, 403, { error: "Ödeme yalnızca JARVIS sitesinden başlatılabilir." });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Sipariş veritabanı şu anda kullanılamıyor." });
      const input = await body(req);
      // Render traffic passes through Cloudflare; CF-Connecting-IP is the edge-provided client address.
      // Do not trust X-Forwarded-For here: caller-supplied values can be appended by proxies.
      const clientIp = typeof req.headers["cf-connecting-ip"] === "string" ? req.headers["cf-connecting-ip"] : "";
      const result = await initializeIyziCheckout({ pool, orderId: input.orderId, input, ip: clientIp, env: process.env });
      return send(res, result.status, result.body);
    }
    if (req.method === "POST" && url.pathname === "/api/payments/iyzico/callback") {
      if (!dbConfigured || !pool || !await ensureDatabaseReady()) return send(res, 503, { error: "Ödeme sonucu şu anda doğrulanamıyor." });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
      const input = await body(req);
      const result = await completeIyziCheckout({ pool, token: String(input.token || ""), env: process.env });
      const message = result.body?.paid
        ? "Ödemeniz iyzico üzerinden doğrulandı. Siparişiniz alındı."
        : result.body?.pendingReview
          ? "Ödeme sonucu incelemede. Siparişiniz henüz onaylanmadı."
          : "Ödeme tamamlanamadı veya henüz doğrulanamadı. Lütfen sipariş durumunuzu daha sonra kontrol edin.";
      res.writeHead(result.status >= 500 ? result.status : 200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff"
      });
      return res.end(`<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>JARVIS ödeme sonucu</title><body style="margin:0;background:#101116;color:#f5f1e8;font:16px system-ui;padding:40px"><main style="max-width:560px;margin:10vh auto;padding:28px;border:1px solid #50483a;border-radius:16px"><h1>JARVIS · Ödeme sonucu</h1><p>${message}</p><a style="color:#e4c98e" href="/">Ana sayfaya dön</a></main></body></html>`);
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/payments/webhook/")) {
      if (!dbConfigured || !pool) return send(res, 503, { error: "Kalıcı veritabanı henüz yapılandırılmadı." });
      if (!await ensureDatabaseReady()) return send(res, 503, { error: "Veritabanı şeması hazırlanamadı." });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
      await body(req);
      return handleRealOperations({ req, res, url, pool, send, body });
    }
    if (url.pathname.startsWith("/api/real/") && url.pathname !== "/api/real/status") {
      if (req.headers.cookie && (req.headers.origin ? !sameOrigin(req) : req.method !== "GET")) return send(res, 403, { error: "İzin verilmeyen kaynak." });
      if (!authorized(req)) return send(res, 401, { error: "Yetkili oturum gerekli." });
      if (!dbConfigured || !pool) return send(res, 503, { error: "Kalıcı veritabanı henüz yapılandırılmadı.", code: "DATABASE_NOT_CONFIGURED" });
      if (!await ensureDatabaseReady()) return send(res, 503, { error: "Veritabanı şeması hazırlanamadı.", code: "DATABASE_MIGRATION_FAILED" });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
    }
    if (req.method === "POST" && url.pathname === "/api/real/autonomy/runs") {
      const input = await body(req);
      let researchRefresh = null;
      try {
        researchRefresh = await refreshResearchEvidenceIfStale({ pool, businessId: input.businessId });
      } catch (error) {
        console.warn("Public research refresh skipped; continuing with stored evidence:", error.message);
        researchRefresh = {
          status: 503,
          body: { ok: false, refreshed: false, error: "Public research refresh failed; existing evidence will be used." },
        };
      }
      const result = await startAutonomyRun({ pool, businessId: input.businessId, trigger: input.trigger || "manual", idempotencyKey: input.idempotencyKey });
      if (result.body && result.status < 400) result.body.researchRefresh = researchRefresh?.body || null;
      return send(res, result.status, result.body);
    }
    if (req.method === "GET" && url.pathname === "/api/real/autonomy/workers") {
      const result = await pool.query(
        `SELECT worker_id, CASE WHEN last_seen_at > now() - interval '90 seconds' THEN 'online' ELSE 'offline' END AS status,
                model, worker_version, last_seen_at
         FROM autonomy_workers ORDER BY last_seen_at DESC`,
      );
      return send(res, 200, { ok: true, workers: result.rows, onlineCount: result.rows.filter(worker => worker.status === "online").length, staleAfterSeconds: 90 });
    }
    if (req.method === "GET" && url.pathname === "/api/real/autonomy/schedule") {
      const businessId = url.searchParams.get("businessId") || "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
      const result = await pool.query(
        "SELECT business_id, enabled, interval_hours, next_run_at, last_run_at, last_error FROM autonomy_schedules WHERE business_id = $1",
        [businessId],
      );
      return send(res, 200, { ok: true, schedule: result.rows[0] || { business_id: businessId, enabled: false, interval_hours: 24, next_run_at: null, last_run_at: null, last_error: null } });
    }
    if (req.method === "POST" && url.pathname === "/api/real/autonomy/schedule") {
      const input = await body(req);
      const result = await setAutonomySchedule({ pool, businessId: input.businessId, enabled: input.enabled, intervalHours: input.intervalHours ?? 24 });
      return send(res, result.status, result.body);
    }
    if (req.method === "GET" && url.pathname === "/api/real/autonomy/tasks") {
      const result = await listAutonomyTasks({ pool, businessId: url.searchParams.get("businessId"), runId: url.searchParams.get("runId") || null });
      return send(res, result.status, result.body);
    }
    const autonomyRunAction = url.pathname.match(/^\/api\/real\/autonomy\/runs\/([0-9a-f-]{36})\/(pause|resume)$/i);
    if (req.method === "POST" && autonomyRunAction) {
      const input = await body(req);
      const action = autonomyRunAction[2] === "pause" ? pauseAutonomyRun : resumeAutonomyRun;
      const result = await action({ pool, businessId: input.businessId, runId: autonomyRunAction[1] });
      return send(res, result.status, result.body);
    }
    if (req.method === "GET" && url.pathname === "/api/real/agent/proposals") {
      const businessId = url.searchParams.get("businessId") || "";
      const status = url.searchParams.get("status") || "pending";
      const result = await listRealAgentProposals({ pool, businessId, status });
      return send(res, result.status, result.body);
    }
    const proposalDecisionMatch = url.pathname.match(/^\/api\/real\/agent\/proposals\/([0-9a-f-]{36})\/(approve|reject)$/i);
    if (req.method === "POST" && proposalDecisionMatch) {
      const input = await body(req);
      const result = await decideRealAgentProposal({
        pool,
        proposalId: proposalDecisionMatch[1],
        decision: proposalDecisionMatch[2] === "approve" ? "approved" : "rejected",
        reason: input.reason || "",
      });
      return send(res, result.status, result.body);
    }
    if (req.method === "POST" && url.pathname === "/api/real/agent/proposals") {
      const input = await body(req);
      const result = await createRealAgentProposal({
        pool,
        businessId: input.businessId,
        brief: input.brief,
      });
      return send(res, result.status, result.body);
    }
    if (req.method === "GET" && url.pathname === "/api/real/workspaces") {
      const result = await pool.query("SELECT id, name, base_currency, created_at FROM workspaces ORDER BY created_at DESC");
      return send(res, 200, { ok: true, workspaces: result.rows });
    }
    if (req.method === "POST" && url.pathname === "/api/real/workspaces") {
      const input = await body(req);
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (name.length < 2 || name.length > 80) return send(res, 400, { error: "Çalışma alanı adı 2-80 karakter olmalı." });
      const result = await pool.query(
        "INSERT INTO workspaces (name) VALUES ($1) RETURNING id, name, base_currency, created_at",
        [name]
      );
      return send(res, 201, { ok: true, workspace: result.rows[0] });
    }
    if (req.method === "GET" && url.pathname === "/api/real/businesses") {
      const result = await pool.query(
        "SELECT id, workspace_id, name, legal_status, status, description, created_at, updated_at FROM businesses ORDER BY created_at DESC"
      );
      return send(res, 200, { ok: true, businesses: result.rows });
    }
    if (req.method === "POST" && url.pathname === "/api/real/businesses") {
      const input = await body(req);
      const workspaceId = String(input.workspaceId || "");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const description = typeof input.description === "string" ? input.description.trim().slice(0, 2000) : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(workspaceId)) return send(res, 400, { error: "Geçerli workspaceId gerekli." });
      if (name.length < 2 || name.length > 100) return send(res, 400, { error: "Şirket adı 2-100 karakter olmalı." });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const created = await client.query(
          "INSERT INTO businesses (workspace_id, name, description) VALUES ($1, $2, $3) RETURNING id, workspace_id, name, legal_status, status, description, created_at",
          [workspaceId, name, description]
        );
        const business = created.rows[0];
        const agentRoles = ["Founder / CEO", "Research", "Product", "Growth", "Sales", "Finance / Compliance"];
        for (const role of agentRoles) {
          await client.query("INSERT INTO agents (business_id, role) VALUES ($1, $2)", [business.id, role]);
        }
        await client.query(
          "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1, $2, 'user', 'business.created', $3::jsonb)",
          [workspaceId, business.id, JSON.stringify({ name })]
        );
        await client.query("COMMIT");
        return send(res, 201, { ok: true, business, agentsCreated: agentRoles.length });
      } catch (error) {
        await client.query("ROLLBACK");
        if (error.code === "23503") return send(res, 404, { error: "Çalışma alanı bulunamadı." });
        throw error;
      } finally {
        client.release();
      }
    }
    if (req.method === "GET" && url.pathname === "/api/real/opportunities") {
      const businessId = url.searchParams.get("businessId") || "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
      const result = await pool.query(
        "SELECT id, business_id, title, problem, target_customer, evidence, estimated_cost_minor, proposed_price_minor, status, created_at FROM opportunities WHERE business_id = $1 ORDER BY created_at DESC",
        [businessId]
      );
      return send(res, 200, { ok: true, opportunities: result.rows });
    }
    if (req.method === "POST" && url.pathname === "/api/real/opportunities") {
      const input = await body(req);
      const businessId = String(input.businessId || "");
      const title = typeof input.title === "string" ? input.title.trim() : "";
      const problem = typeof input.problem === "string" ? input.problem.trim() : "";
      const targetCustomer = typeof input.targetCustomer === "string" ? input.targetCustomer.trim() : "";
      const evidence = Array.isArray(input.evidence) ? input.evidence : [];
      const estimatedCostMinor = Number(input.estimatedCostMinor ?? 0);
      const proposedPriceMinor = Number(input.proposedPriceMinor ?? 0);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
      if (!title || title.length > 160 || !problem || problem.length > 3000 || !targetCustomer || targetCustomer.length > 500) return send(res, 400, { error: "Fırsat başlığı, problem ve hedef müşteri alanları zorunlu." });
      if (evidence.length < 1 || evidence.length > 20 || evidence.some(item => !item || typeof item.url !== "string" || !/^https:\/\//i.test(item.url) || typeof item.observedAt !== "string" || !Number.isFinite(Date.parse(item.observedAt)))) return send(res, 400, { error: "En az bir HTTPS kaynak URL'si ve geçerli gözlem tarihi içeren kanıt gerekli." });
      if (!Number.isSafeInteger(estimatedCostMinor) || estimatedCostMinor < 0 || !Number.isSafeInteger(proposedPriceMinor) || proposedPriceMinor < 0) return send(res, 400, { error: "Maliyet ve fiyat kuruş cinsinden pozitif tam sayı olmalı." });
      const result = await pool.query(
        "INSERT INTO opportunities (business_id, title, problem, target_customer, evidence, estimated_cost_minor, proposed_price_minor) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING id, business_id, title, problem, target_customer, evidence, estimated_cost_minor, proposed_price_minor, status, created_at",
        [businessId, title, problem, targetCustomer, JSON.stringify(evidence), estimatedCostMinor, proposedPriceMinor]
      );
      return send(res, 201, { ok: true, opportunity: result.rows[0] });
    }
    if (req.method === "GET" && url.pathname === "/api/real/products") {
      const businessId = url.searchParams.get("businessId") || "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
      const result = await pool.query(
        "SELECT id, business_id, opportunity_id, name, description, price_minor, currency, status, public_url, created_at FROM products WHERE business_id = $1 ORDER BY created_at DESC",
        [businessId]
      );
      return send(res, 200, { ok: true, products: result.rows });
    }
    if (req.method === "POST" && url.pathname === "/api/real/products") {
      const input = await body(req);
      const businessId = String(input.businessId || "");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const description = typeof input.description === "string" ? input.description.trim().slice(0, 5000) : "";
      const priceMinor = Number(input.priceMinor);
      const opportunityId = input.opportunityId || null;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(businessId)) return send(res, 400, { error: "Geçerli businessId gerekli." });
      if (name.length < 2 || name.length > 160 || !Number.isSafeInteger(priceMinor) || priceMinor <= 0) return send(res, 400, { error: "Ürün adı ve kuruş cinsinden pozitif tam sayı fiyat gerekli." });
      if (opportunityId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(opportunityId))) return send(res, 400, { error: "Geçersiz opportunityId." });
      const result = await pool.query(
        "INSERT INTO products (business_id, opportunity_id, name, description, price_minor) SELECT $1, $2, $3, $4, $5 WHERE $2::uuid IS NULL OR EXISTS (SELECT 1 FROM opportunities WHERE id = $2 AND business_id = $1) RETURNING id, business_id, opportunity_id, name, description, price_minor, currency, status, public_url, created_at",
        [businessId, opportunityId, name, description, priceMinor]
      );
      if (!result.rows[0]) return send(res, 404, { error: "Fırsat kaydı bu işletmeye ait değil veya bulunamadı." });
      return send(res, 201, { ok: true, product: result.rows[0] });
    }
    if (url.pathname.startsWith("/api/real/")) {
      const handled = await handleRealOperations({ req, res, url, pool, send, body });
      if (handled !== false) return;
    }
    if (req.method === "POST" && url.pathname === "/api/agent/round") {
      if (req.headers.cookie && !sameOrigin(req)) return send(res, 403, { error: "İzin verilmeyen kaynak." });
      if (!authorized(req)) return send(res, 401, { error: "Simülasyon erişim anahtarı gerekli." });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
      if (!apiKey) return send(res, 503, { error: "AI motoru henüz yapılandırılmadı. Sunucuya AI_BASE_URL, AI_API_KEY ve AI_MODEL eklenmeli." });
      const input = await body(req);
      if (!input.company || typeof input.company !== "object") return send(res, 400, { error: "Şirket bağlamı gerekli." });
      const roundPrompt = `Sen JARVIS! sanal iş simülasyonunda beş ayrı uzman ajanın koordinasyon toplantısını yönetiyorsun.
Her rol kendi uzmanlığıyla tek bir karar üretir. Yalnızca verilen sanal şirket/pazar verisini kullan; gerçek dünyada işlem yaptığını iddia etme.
Tam olarak şu beş rol için birer karar döndür: CEO / Strateji, Ürün ajanı, Pazarlama ajanı, Satış ajanı, Finans ajanı.
Yalnızca geçerli JSON döndür: {"decisions":[{"role":"CEO / Strateji","decision":"...","reasoning":"...","action":{"type":"price|marketing|product|strategy","value":number,"note":"..."},"risk":"low|medium|high","kpi":"..."}]}.
Kurallar: price için value 1-100000; marketing ve product için 0-100; strategy için value 0. Her karar ölçülü, uygulanabilir ve şirketin nakit durumuyla uyumlu olsun. Finans ajanı nakit ve gider riskini, ürün ajanı kaliteyi, pazarlama ajanı bütçeyi, satış ajanı fiyat/müşteri dönüşümünü, CEO ajanı genel stratejiyi değerlendirsin. Beş rolün tamamını bir kez kullan.`;
      const context = JSON.stringify({ company: input.company, market: input.market || {}, competitors: input.competitors || [] });
      const response = await fetch(`${modelBase}/chat/completions`, {
        method: "POST",
        headers: { "authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: modelName, temperature: 0.3, response_format: { type: "json_object" }, messages: [{ role: "system", content: roundPrompt }, { role: "user", content: context }] }),
        signal: AbortSignal.timeout(25_000)
      });
      if (!response.ok) {
        const providerStatus = response.status;
        const providerMessage = providerStatus === 401 || providerStatus === 403
          ? "Groq API anahtarı geçersiz veya yetkisiz."
          : providerStatus === 404
            ? "Model kimliği veya API adresi bulunamadı."
            : providerStatus === 429
              ? "Groq kullanım limiti veya kotası aşıldı."
              : providerStatus >= 500
                ? "Groq tarafında geçici sunucu hatası var."
                : "Groq isteği reddetti; sağlayıcı durum kodunu kontrol edin.";
        console.error("AI provider rejected request:", { status: providerStatus, model: modelName, base: modelBase });
        return send(res, 502, { error: providerMessage, providerStatus });
      }
      const result = await response.json();
      const content = result.choices?.[0]?.message?.content;
      if (typeof content !== "string") return send(res, 502, { error: "Model yanıtı boş veya geçersiz." });
      let payload;
      try { payload = JSON.parse(content); } catch { return send(res, 502, { error: "Model geçerli JSON döndürmedi." }); }
      const requiredRoles = ["CEO / Strateji", "Ürün ajanı", "Pazarlama ajanı", "Satış ajanı", "Finans ajanı"];
      if (!Array.isArray(payload.decisions) || payload.decisions.length !== requiredRoles.length) return send(res, 502, { error: "Ajan toplantısı beş karar üretmedi." });
      const seen = new Set();
      for (const d of payload.decisions) {
        if (!requiredRoles.includes(d.role) || seen.has(d.role) || typeof d.decision !== "string" || !d.decision.trim() || typeof d.reasoning !== "string" || !d.action || !["price", "marketing", "product", "strategy"].includes(d.action.type) || !Number.isFinite(d.action.value) || typeof d.action.note !== "string" || !["low", "medium", "high"].includes(d.risk)) return send(res, 502, { error: "Ajan kararı doğrulama denetiminden geçemedi." });
        if ((d.action.type === "price" && (d.action.value < 1 || d.action.value > 100000)) || (["marketing", "product"].includes(d.action.type) && (d.action.value < 0 || d.action.value > 100)) || (d.action.type === "strategy" && d.action.value !== 0)) return send(res, 502, { error: "Ajan eylemi izin verilen sınırların dışında." });
        seen.add(d.role);
      }
      if (requiredRoles.some(role => !seen.has(role))) return send(res, 502, { error: "Ajan toplantısında eksik rol var." });
      return send(res, 200, { ok: true, model: modelName, decisions: payload.decisions });
    }
    if (req.method === "POST" && url.pathname === "/api/agent/decide") {
      if (req.headers.cookie && !sameOrigin(req)) return send(res, 403, { error: "İzin verilmeyen kaynak." });
      if (!authorized(req)) return send(res, 401, { error: "Simülasyon erişim anahtarı gerekli." });
      if (!rateLimit(req)) return send(res, 429, { error: "Dakikalık istek sınırına ulaşıldı." });
      if (!apiKey) return send(res, 503, { error: "AI motoru henüz yapılandırılmadı. Sunucuya AI_BASE_URL, AI_API_KEY ve AI_MODEL eklenmeli." });
      const input = await body(req);
      if (!roles.has(input.role)) return send(res, 400, { error: "Geçersiz ajan rolü." });
      if (!input.company || typeof input.company !== "object") return send(res, 400, { error: "Şirket bağlamı gerekli." });
      const context = JSON.stringify({ role: input.role, company: input.company, market: input.market || {}, competitors: input.competitors || [] });
      const response = await fetch(`${modelBase}/chat/completions`, {
        method: "POST",
        headers: { "authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: modelName, temperature: 0.35, response_format: { type: "json_object" }, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: context }] }),
        signal: AbortSignal.timeout(25_000)
      });
      if (!response.ok) {
        const providerStatus = response.status;
        const providerMessage = providerStatus === 401 || providerStatus === 403
          ? "Groq API anahtarı geçersiz veya yetkisiz."
          : providerStatus === 404
            ? "Model kimliği veya API adresi bulunamadı."
            : providerStatus === 429
              ? "Groq kullanım limiti veya kotası aşıldı."
              : providerStatus >= 500
                ? "Groq tarafında geçici sunucu hatası var."
                : "Groq isteği reddetti; sağlayıcı durum kodunu kontrol edin.";
        console.error("AI provider rejected request:", { status: providerStatus, model: modelName, base: modelBase });
        return send(res, 502, { error: providerMessage, providerStatus });
      }
      const result = await response.json();
      const content = result.choices?.[0]?.message?.content;
      if (typeof content !== "string") return send(res, 502, { error: "Model yanıtı boş veya geçersiz." });
      let decision;
      try { decision = JSON.parse(content); } catch { return send(res, 502, { error: "Model geçerli JSON döndürmedi." }); }
      if (!decision.decision || !decision.reasoning || !decision.action || !["price", "marketing", "product", "strategy"].includes(decision.action.type) || !Number.isFinite(decision.action.value) || typeof decision.action.note !== "string" || !["low", "medium", "high"].includes(decision.risk)) return send(res, 502, { error: "Model yanıtı karar şemasına uymuyor." });
      if (decision.action.type === "marketing" && (decision.action.value < 0 || decision.action.value > 100)) return send(res, 502, { error: "Pazarlama kararı 0-100 sanal birim aralığında olmalı." });
      console.info("AI provider response validated:", { route: "/api/agent/decide", model: modelName, actionType: decision.action.type, marketingUnits: decision.action.type === "marketing" ? decision.action.value : undefined });
      return send(res, 200, { ok: true, model: modelName, decision });
    }
    const publicPages = new Map([
      ["/", ["index.html", "text/html; charset=utf-8"]],
      ["/hizmetler", ["services.html", "text/html; charset=utf-8"]],
      ["/mesafeli-satis", ["distance-sales.html", "text/html; charset=utf-8"]],
      ["/iptal-iade", ["refund.html", "text/html; charset=utf-8"]],
      ["/gizlilik", ["privacy.html", "text/html; charset=utf-8"]],
      ["/kvkk", ["kvkk.html", "text/html; charset=utf-8"]],
      ["/iletisim", ["contact.html", "text/html; charset=utf-8"]],
      ["/satinal", ["checkout.html", "text/html; charset=utf-8"]],
      ["/checkout.js", ["checkout.js", "text/javascript; charset=utf-8"]],
      ["/site.css", ["site.css", "text/css; charset=utf-8"]]
    ]);
    if (req.method === "GET" && publicPages.has(url.pathname)) {
      const [file, contentType] = publicPages.get(url.pathname);
      const content = await readFile(path.join(root, "website", file));
      res.writeHead(200, { "content-type": contentType, "cache-control": "no-cache", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'" });
      return res.end(content);
    }
    if (req.method === "GET" && url.pathname === "/app") {
      const html = await readFile(path.join(root, "app.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(html);
    }
    return send(res, 404, { error: "Bulunamadı." });
  } catch (error) {
    const status = error?.name === "TimeoutError" ? 504
      : error instanceof SyntaxError ? 400
      : error?.message === "İstek boyutu sınırı aşıldı." ? 413
      : 500;
    const message = status === 504 ? "AI sağlayıcısı zaman aşımına uğradı."
      : status === 400 || status === 413 ? error.message
      : "Sunucu isteği işlerken beklenmeyen bir hata oluştu.";
    if (status === 500) console.error("Request failed:", error.message);
    return send(res, status, { error: message });
  }
});
const autonomySchedulerTimer = setInterval(async () => {
  if (!await ensureDatabaseReady()) return;
  try {
    const result = await runDueAutonomySchedules({ pool });
    if (result.started) console.info("Scheduled autonomy cycles started:", result.started);
  } catch (error) {
    console.error("Autonomy scheduler tick failed:", error.message);
  }
}, 60_000);
autonomySchedulerTimer.unref?.();
server.listen(port, "0.0.0.0", () => console.log(`JARVIS agent gateway listening on ${port}`));
