import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, timingSafeEqual } from "node:crypto";

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const modelBase = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
const modelName = process.env.AI_MODEL || "gpt-4o-mini";
const apiKey = process.env.AI_API_KEY || "";
const accessToken = process.env.SIM_ACCESS_TOKEN || "";
const hits = new Map();
const maxBody = 48_000;

const roles = new Set(["CEO / Strateji", "Ürün ajanı", "Pazarlama ajanı", "Satış ajanı", "Finans ajanı"]);
const systemPrompt = `Sen JARVIS! simülasyonundaki bir şirketin karar ajanısın. Sadece verilen sanal şirket verileriyle çalışırsın. Gerçek dünyada işlem yaptığını iddia etme; dışarıya mesaj gönderme, ödeme yapma, hesap açma veya gerçek para hareketi önerme. Bir ekonomik simülasyonda ölçülü, tutarlı ve uygulanabilir karar ver. Yalnızca geçerli JSON döndür: {"decision":"...","reasoning":"...","action":{"type":"price|marketing|product|strategy","value":number,"note":"..."},"risk":"low|medium|high","kpi":"..."}.`;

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
  return JSON.parse(raw || "{}");
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
function signSession(exp) {
  return createHmac("sha256", accessToken).update(String(exp)).digest("hex");
}
function validSession(req) {
  if (!accessToken) return false;
  const cookies = Object.fromEntries((req.headers.cookie || "").split(";").map(v => v.trim()).filter(Boolean).map(v => {
    const i = v.indexOf("=");
    return i < 0 ? [v, ""] : [v.slice(0, i), decodeURIComponent(v.slice(i + 1))];
  }));
  const [expText, signature] = (cookies.jarvis_session || "").split(".");
  const exp = Number(expText);
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000) || !signature) return false;
  return safeEqual(signature, signSession(exp));
}
function authorized(req) {
  if (!accessToken) return false;
  const bearer = req.headers.authorization || "";
  return safeEqual(bearer, `Bearer ${accessToken}`) || validSession(req);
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
      const exp = Math.floor(Date.now() / 1000) + 900;
      const cookie = `jarvis_session=${exp}.${signSession(exp)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900`;
      res.writeHead(204, { "set-cookie": cookie, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return res.end();
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { ok: true, engine: "jarvis-agent-gateway", version: "0.1.0", aiConfigured: Boolean(apiKey), accessConfigured: Boolean(accessToken), model: apiKey ? modelName : null });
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
      if (!response.ok) return send(res, 502, { error: "Model sağlayıcısından yanıt alınamadı.", providerStatus: response.status });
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
      if (!response.ok) return send(res, 502, { error: "Model sağlayıcısından yanıt alınamadı.", providerStatus: response.status });
      const result = await response.json();
      const content = result.choices?.[0]?.message?.content;
      if (typeof content !== "string") return send(res, 502, { error: "Model yanıtı boş veya geçersiz." });
      let decision;
      try { decision = JSON.parse(content); } catch { return send(res, 502, { error: "Model geçerli JSON döndürmedi." }); }
      if (!decision.decision || !decision.reasoning || !decision.action || !["price", "marketing", "product", "strategy"].includes(decision.action.type) || !Number.isFinite(decision.action.value) || typeof decision.action.note !== "string" || !["low", "medium", "high"].includes(decision.risk)) return send(res, 502, { error: "Model yanıtı karar şemasına uymuyor." });
      return send(res, 200, { ok: true, model: modelName, decision });
    }
    if (req.method === "GET" && url.pathname === "/") {
      const html = await readFile(path.join(root, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
      return res.end(html);
    }
    return send(res, 404, { error: "Bulunamadı." });
  } catch (error) {
    const status = error?.name === "TimeoutError" ? 504 : 400;
    return send(res, status, { error: status === 504 ? "AI sağlayıcısı zaman aşımına uğradı." : (error.message || "İstek işlenemedi.") });
  }
});
server.listen(port, "0.0.0.0", () => console.log(`JARVIS agent gateway listening on ${port}`));
