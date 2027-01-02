import { scoreBusinessModels } from "./business-model-scoring.js";
import { randomUUID } from "node:crypto";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const taskPlan = [
  ["market_research", "Pazar araştırması", "Şirket profilini, hedef coğrafyayı, fırsat kayıtlarını ve sağlanan kaynak kanıtlarını incele. Canlı web taraması yapmış gibi davranma. Kaynak yoksa bunu açıkça belirt; hedef müşteri, talep sinyalleri, alternatif çözümler, rakipler ve doğrulanması gereken sorular için somut araştırma planı üret. Her iddiayı kaynak ve gözlem tarihiyle ayır; kanıt uydurma."],
  ["opportunity_validation", "Fırsat doğrulama", "Fırsatları kanıt kalitesi, erişilebilir pazar, gerçek ödeme isteği, rekabet, başlangıç maliyeti, zaman ve yasal uygulanabilirlik açısından karşılaştır. E-ticaret veya ürün satışı varsayma; ürün, hizmet, yazılım/API, içerik, lisanslama, abonelik, komisyon/affiliate, pazar yeri, B2B ortaklık ve diğer yasal gelir modellerini kanıta göre değerlendir."],
  ["product_planning", "İş modeli ve teslimat planı", "En güçlü fırsat için en düşük maliyetli, ölçülebilir ve yasal deneyi veya teslim edilebilir iş varlığını tasarla. Yazılım/API, dijital varlık, içerik, lisans, hizmet, ortaklık veya ürün olabilir; fiziksel ürün ya da klasik e-ticaret varsayma. Kapsam, maliyet, başarı ölçütü ve kabul testlerini tanımla; gerçekten üretildiğini veya yayımlandığını iddia etme."],
  ["growth_planning", "Büyüme planı", "Seçilen iş modeline uygun organik keşif, SEO, faydalı içerik, topluluklar, dizinler, ortaklıklar ve izinli bire bir erişim kanallarını karşılaştır. Spam, izinsiz toplu mesaj, sahte etkileşim veya yanıltıcı reklam kullanma. Harcama yapma; maliyet ve beklenen KPI varsayımlarını belirt."],
  ["sales_analysis", "Gelir modeli analizi", "Doğrudan satışla sınırlı kalma: abonelik, kullanım bazlı ücret, lisans, komisyon, affiliate, reklam, içerik geliri, ortaklık ve B2B gelir modellerini karşılaştır. Birim ekonomi, fiyatlama, edinim maliyeti, net gelir ve doğrulama deneyini hesapla. Varsayımları gerçek müşteri, sipariş veya gelir gibi sunma."],
  ["strategy_evaluation", "Gelir modeli portföy değerlendirmesi", "Her yasal gelir modelini ayrı değerlendir: yazılım/API, dijital varlık, içerik, lisans, abonelik, hizmet, affiliate/komisyon, pazar yeri, reklam, ortaklık ve diğer modeller. input.modelPortfolio içindeki deterministik puanları değiştirme veya kanıt yokken sayı uydurma. Her model için kanıt açığını, en ucuz doğrulama deneyini, beklenen süreyi ve ölçülebilir başarı/başarısızlık eşiğini belirt. Hiçbir dış işlem yapma."],
  ["finance_compliance_review", "Finans ve uyum denetimi", "Bütçe, nakit riski, vergi, tüketici, veri koruma, fikri mülkiyet ve hedef ülke bazlı yükümlülükleri değerlendir. Şirketin resmî olarak kurulduğunu varsayma. Şirket kurma, ödeme, sözleşme veya hukuki taahhüt işlemi yapma; belirsiz mevzuat konularını açıkça işaretle."],
];

export async function startAutonomyRun({ pool, businessId, trigger = "manual", idempotencyKey }) {
  if (!uuidPattern.test(String(businessId || ""))) return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  if (!["manual", "scheduled", "system"].includes(trigger)) return { status: 400, body: { error: "Geçersiz tetikleyici." } };
  const key = typeof idempotencyKey === "string" && idempotencyKey.trim().length >= 8 && idempotencyKey.length <= 160
    ? idempotencyKey.trim() : null;
  if (!key) return { status: 400, body: { error: "8-160 karakterlik idempotencyKey gerekli." } };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query("SELECT id, business_id, status, created_at FROM autonomy_runs WHERE idempotency_key = $1", [key]);
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return { status: 200, body: { ok: true, run: existing.rows[0], reused: true } };
    }
    const businessResult = await client.query(
      "SELECT id, workspace_id, name, description, legal_status, status FROM businesses WHERE id = $1 FOR UPDATE",
      [businessId],
    );
    const business = businessResult.rows[0];
    if (!business) {
      await client.query("ROLLBACK");
      return { status: 404, body: { error: "Şirket bulunamadı." } };
    }
    if (business.status === "paused" || business.status === "closed") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Duraklatılmış veya kapatılmış şirket için otonom döngü başlatılamaz." } };
    }
    const agents = await client.query(
      "SELECT id, role FROM agents WHERE business_id = $1 AND status = 'active' ORDER BY created_at ASC",
      [businessId],
    );
    const [opportunities, products, operations, researchEvidence, priorLearnings] = await Promise.all([
      client.query(
        "SELECT id, title, problem, target_customer, evidence, estimated_cost_minor, proposed_price_minor, status, created_at FROM opportunities WHERE business_id = $1 ORDER BY created_at DESC LIMIT 20",
        [businessId],
      ),
      client.query(
        "SELECT id, opportunity_id, name, description, price_minor, currency, status FROM products WHERE business_id = $1 ORDER BY created_at DESC LIMIT 20",
        [businessId],
      ),
      client.query(
        `SELECT
          (SELECT count(*)::int FROM orders WHERE business_id = $1) AS order_count,
          (SELECT count(*)::int FROM orders WHERE business_id = $1 AND status IN ('paid','fulfilled')) AS paid_order_count,
          (SELECT count(*)::int FROM orders WHERE business_id = $1 AND status = 'fulfilled') AS fulfilled_order_count,
          (SELECT count(*)::int FROM ledger_entries WHERE business_id = $1) AS ledger_entry_count`,
        [businessId],
      ),
      client.query(
        `SELECT id, source_id, source_name, publisher, source_kind, title, source_url,
                published_at, observed_at, excerpt
         FROM (
           SELECT id, source_id, source_name, publisher, source_kind, title, source_url,
                  published_at, observed_at, excerpt,
                  ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY observed_at DESC, created_at DESC) AS source_rank
           FROM research_evidence WHERE business_id = $1
         ) evidence
         WHERE source_rank <= 6
         ORDER BY observed_at DESC, source_id ASC, created_at DESC LIMIT 30`,
        [businessId],
      ),
      client.query(
        `SELECT task_type, learning_text, evidence_refs, evidence_status, verified_outcome, created_at
         FROM autonomy_learning_records
         WHERE business_id = $1
         ORDER BY created_at DESC LIMIT 30`,
        [businessId],
      ),
    ]);
    const businessContext = {
      businessName: business.name,
      businessStatus: business.status,
      legalStatus: business.legal_status,
      description: business.description,
      operatingPrinciples: {
        objective: "Build a lawful, sustainable company that pursues verifiable real-world net income; do not default to conventional e-commerce or product storefronts.",
        revenueModels: ["software_or_api", "digital_assets", "content", "licensing", "subscription", "services", "affiliate_or_commission", "marketplace", "advertising", "partnerships", "other_legal_models"],
        costPolicy: "Prefer free or low-cost experiments. Do not spend money, subscribe, create accounts, sign contracts, or send external messages without explicit authorization.",
        truthPolicy: "Separate sourced facts, assumptions, forecasts, simulated values, and verified real-world outcomes. Virtual money is never real revenue or expense.",
      },
      opportunities: opportunities.rows,
      modelPortfolio: scoreBusinessModels(
        opportunities.rows,
        new Set(researchEvidence.rows.map(item => item.id)),
      ),
      products: products.rows,
      operations: operations.rows[0] || {},
      researchEvidence: researchEvidence.rows,
      priorLearnings: priorLearnings.rows,
      learningPolicy: "Prior learnings are agent-generated analysis, not verified facts. Use source-linked references only as pointers to stored public research. Never convert forecasts, agent text, or simulated balances into demand, purchases, or revenue evidence. Verified outcomes require independently verified provider events and reconciled ledger records.",
    };
    const runResult = await client.query(
      "INSERT INTO autonomy_runs (business_id, status, trigger, idempotency_key, started_at) VALUES ($1, 'running', $2, $3, now()) RETURNING id, business_id, status, trigger, created_at",
      [businessId, trigger, key],
    );
    const run = runResult.rows[0];
    const agentFor = role => agents.rows.find(agent => {
      const normalized = agent.role.toLowerCase();
      return role === "market_research" ? normalized.includes("research")
        : role === "strategy_evaluation" ? normalized.includes("ceo") || normalized.includes("founder")
        : role === "opportunity_validation" ? normalized.includes("ceo") || normalized.includes("founder")
        : role === "product_planning" ? normalized.includes("product")
        : role === "growth_planning" ? normalized.includes("growth") || normalized.includes("pazarlama")
        : role === "sales_analysis" ? normalized.includes("sales") || normalized.includes("satış")
        : normalized.includes("finance") || normalized.includes("compliance");
    }) || agents.rows[0];
    for (const [taskType, title, instructions] of taskPlan) {
      const agent = agentFor(taskType);
      await client.query(
        `INSERT INTO autonomy_tasks
          (run_id, business_id, agent_id, task_type, title, instructions, input, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [run.id, businessId, agent?.id || null, taskType, title, instructions,
          JSON.stringify(businessContext),
          `${key}:${taskType}`],
      );
    }
    await client.query(
      "INSERT INTO audit_events (workspace_id, business_id, actor_type, event_type, details) VALUES ($1, $2, 'system', 'autonomy.run.started', $3::jsonb)",
      [business.workspace_id, businessId, JSON.stringify({ runId: run.id, taskCount: taskPlan.length, trigger })],
    );
    await client.query("COMMIT");
    return { status: 201, body: { ok: true, run, taskCount: taskPlan.length, reused: false, externalActionsPerformed: false } };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") {
      const existing = await pool.query("SELECT id, business_id, status, created_at FROM autonomy_runs WHERE idempotency_key = $1", [key]);
      if (existing.rows[0]) return { status: 200, body: { ok: true, run: existing.rows[0], reused: true } };
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function listAutonomyTasks({ pool, businessId, runId = null }) {
  if (!uuidPattern.test(String(businessId || "")) || (runId && !uuidPattern.test(String(runId)))) {
    return { status: 400, body: { error: "Geçerli businessId/runId gerekli." } };
  }
  const values = [businessId];
  if (runId) values.push(runId);
  const result = await pool.query(
    `SELECT t.id, t.run_id, t.agent_id, t.task_type, t.title, t.status, t.result, t.attempts, t.last_error, t.created_at, t.updated_at,
            r.status AS run_status
     FROM autonomy_tasks t JOIN autonomy_runs r ON r.id = t.run_id
     WHERE t.business_id = $1${runId ? " AND t.run_id = $2" : ""} ORDER BY t.created_at DESC LIMIT 200`,
    values,
  );
  return { status: 200, body: { ok: true, tasks: result.rows } };
}

export async function claimAutonomyTask({ pool, workerId }) {
  if (typeof workerId !== "string" || !/^[a-zA-Z0-9._-]{3,80}$/.test(workerId)) {
    return { status: 400, body: { error: "Geçerli workerId gerekli." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE autonomy_tasks SET status = 'queued', lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE status = 'leased' AND lease_expires_at < now() AND attempts < 3",
    );
    await client.query(
      `WITH expired AS (
         UPDATE autonomy_tasks
         SET status = 'failed',
             last_error = COALESCE(last_error, 'lease_expired_retry_limit'),
             lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
             updated_at = now()
         WHERE status = 'leased' AND lease_expires_at < now() AND attempts >= 3
         RETURNING id, run_id, business_id, attempts, last_error
       )
       INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details)
       SELECT business_id, 'system', id::text, 'autonomy.task.lease_expired',
         jsonb_build_object(
           'taskId', id, 'runId', run_id, 'attempts', attempts,
           'status', 'failed', 'error', last_error
         )
       FROM expired`,
    );
    // Expired leases can be the final event in a run; finalize those runs here
    // so they do not remain "running" forever after retry exhaustion.
    await client.query(
      `UPDATE autonomy_runs r
       SET status = CASE
             WHEN EXISTS (SELECT 1 FROM autonomy_tasks t WHERE t.run_id = r.id AND t.status IN ('failed','blocked')) THEN 'failed'
             ELSE 'completed'
           END,
           summary = (
             SELECT jsonb_build_object(
               'completed', count(*) FILTER (WHERE t.status = 'completed')::int,
               'failed', count(*) FILTER (WHERE t.status = 'failed')::int,
               'blocked', count(*) FILTER (WHERE t.status = 'blocked')::int,
               'waiting', count(*) FILTER (WHERE t.status IN ('queued','leased'))::int
             ) FROM autonomy_tasks t WHERE t.run_id = r.id
           ),
           finished_at = now()
       WHERE r.status = 'running'
         AND NOT EXISTS (
           SELECT 1 FROM autonomy_tasks t
           WHERE t.run_id = r.id AND t.status IN ('queued','leased')
         )`,
    );
    const found = await client.query(
      `SELECT t.id, t.run_id, t.business_id, t.agent_id, t.task_type, t.title, t.instructions, t.input, t.attempts,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('taskType', prior.task_type, 'title', prior.title, 'result', prior.result) ORDER BY prior.created_at)
           FROM autonomy_tasks prior
           WHERE prior.run_id = t.run_id AND prior.status = 'completed'
         ), '[]'::jsonb) AS prior_results
       FROM autonomy_tasks t JOIN autonomy_runs r ON r.id = t.run_id
       WHERE t.status = 'queued' AND r.status = 'running'
       ORDER BY t.created_at ASC LIMIT 1 FOR UPDATE OF t SKIP LOCKED`,
    );
    const task = found.rows[0];
    if (!task) {
      await client.query("COMMIT");
      return { status: 200, body: { ok: true, task: null } };
    }
    const leaseToken = randomUUID();
    const updated = await client.query(
      "UPDATE autonomy_tasks SET status = 'leased', lease_token = $2, lease_owner = $3, lease_expires_at = now() + interval '120 seconds', attempts = attempts + 1, updated_at = now() WHERE id = $1 RETURNING id, run_id, business_id, agent_id, task_type, title, instructions, input, attempts, lease_expires_at",
      [task.id, leaseToken, workerId],
    );
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, task: { ...updated.rows[0], prior_results: task.prior_results || [], leaseToken } } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function completeAutonomyTask({ pool, taskId, leaseToken, result }) {
  if (!uuidPattern.test(String(taskId || "")) || !uuidPattern.test(String(leaseToken || ""))) {
    return { status: 400, body: { error: "Geçerli taskId ve leaseToken gerekli." } };
  }
  if (!result || typeof result.content !== "string" || result.content.trim().length < 2 || result.content.length > 24000) {
    return { status: 400, body: { error: "Görev sonucu geçersiz." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE autonomy_tasks SET status = 'completed', result = $3::jsonb,
         lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE id = $1 AND lease_token = $2 AND status = 'leased' AND lease_expires_at > now()
       RETURNING id, run_id, business_id, task_type`,
      [taskId, leaseToken, JSON.stringify({ content: result.content.trim(), model: String(result.model || "unknown").slice(0, 100), completedAt: new Date().toISOString() })],
    );
    if (!updated.rows[0]) {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Görev kiralaması geçersiz veya süresi dolmuş." } };
    }
    const candidateRefs = Array.isArray(result.evidenceRefs)
      ? [...new Set(result.evidenceRefs.filter(value => typeof value === "string" && uuidPattern.test(value)))].slice(0, 20)
      : [];
    const verifiedRefs = candidateRefs.length
      ? await client.query(
          "SELECT id FROM research_evidence WHERE business_id = $1 AND id = ANY($2::uuid[])",
          [updated.rows[0].business_id, candidateRefs],
        )
      : { rows: [] };
    const evidenceRefs = verifiedRefs.rows.map(row => row.id);
    await client.query(
      `INSERT INTO autonomy_learning_records
        (business_id, run_id, task_id, task_type, learning_text, evidence_refs, evidence_status)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT (task_id) DO NOTHING`,
      [updated.rows[0].business_id, updated.rows[0].run_id, taskId, updated.rows[0].task_type,
        result.content.trim().slice(0, 6000), JSON.stringify(evidenceRefs),
        evidenceRefs.length ? "source_linked_analysis" : "unverified_analysis"],
    );
    const remaining = await client.query(
      "SELECT count(*)::int AS count FROM autonomy_tasks WHERE run_id = $1 AND status NOT IN ('completed','failed','blocked')",
      [updated.rows[0].run_id],
    );
    let runSummary = null;
    if (remaining.rows[0].count === 0) {
      const counts = await client.query(
        `SELECT
           count(*) FILTER (WHERE status = 'completed')::int AS completed,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           count(*) FILTER (WHERE status = 'blocked')::int AS blocked,
           count(*) FILTER (WHERE status IN ('queued','leased'))::int AS waiting
         FROM autonomy_tasks WHERE run_id = $1`,
        [updated.rows[0].run_id],
      );
      runSummary = counts.rows[0] || { completed: 0, failed: 0, blocked: 0, waiting: 0 };
      const terminalFailure = Number(runSummary.failed) > 0 || Number(runSummary.blocked) > 0;
      await client.query(
        "UPDATE autonomy_runs SET status = $2, summary = $3::jsonb, finished_at = now() WHERE id = $1 AND status = 'running'",
        [updated.rows[0].run_id, terminalFailure ? "failed" : "completed", JSON.stringify(runSummary)],
      );
    }
    await client.query(
      "INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'agent', $2, 'autonomy.task.completed', $3::jsonb)",
      [updated.rows[0].business_id, taskId, JSON.stringify({ taskId, runId: updated.rows[0].run_id, model: String(result.model || "unknown").slice(0, 100), externalActionsPerformed: false })],
    );
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, task: updated.rows[0], runSummary, externalActionsPerformed: false } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function failAutonomyTask({ pool, taskId, leaseToken, error }) {
  if (!uuidPattern.test(String(taskId || "")) || !uuidPattern.test(String(leaseToken || ""))) {
    return { status: 400, body: { error: "Geçerli taskId ve leaseToken gerekli." } };
  }
  const reason = typeof error === "string" ? error.trim().slice(0, 500) : "worker_inference_failed";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE autonomy_tasks SET
         status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'queued' END,
         last_error = $3, lease_token = NULL, lease_owner = NULL,
         lease_expires_at = NULL, updated_at = now()
       WHERE id = $1 AND lease_token = $2 AND status = 'leased' AND lease_expires_at > now()
       RETURNING id, run_id, business_id, task_type, status, attempts`,
      [taskId, leaseToken, reason || "worker_inference_failed"],
    );
    const task = updated.rows[0];
    if (!task) {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Görev kiralaması geçersiz veya süresi dolmuş." } };
    }
    let runStatus = null;
    if (task.status === "failed") {
      const remaining = await client.query(
        "SELECT count(*)::int AS count FROM autonomy_tasks WHERE run_id = $1 AND status IN ('queued','leased')",
        [task.run_id],
      );
      if (remaining.rows[0].count === 0) {
        await client.query(
          `UPDATE autonomy_runs SET status = 'failed',
             summary = (SELECT jsonb_build_object(
               'completed', count(*) FILTER (WHERE status = 'completed')::int,
               'failed', count(*) FILTER (WHERE status = 'failed')::int,
               'blocked', count(*) FILTER (WHERE status = 'blocked')::int,
               'waiting', count(*) FILTER (WHERE status IN ('queued','leased'))::int
             ) FROM autonomy_tasks WHERE run_id = $1),
             finished_at = now()
           WHERE id = $1 AND status = 'running'`,
          [task.run_id],
        );
        runStatus = "failed";
      }
    }
    await client.query(
      "INSERT INTO audit_events (business_id, actor_type, actor_id, event_type, details) VALUES ($1, 'system', $2, 'autonomy.task.failed', $3::jsonb)",
      [task.business_id, task.id, JSON.stringify({ taskId: task.id, runId: task.run_id, attempts: task.attempts, status: task.status, error: reason })],
    );
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, task, retried: task.status === "queued", runStatus } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function pauseAutonomyRun({ pool, businessId, runId }) {
  if (!uuidPattern.test(String(businessId || "")) || !uuidPattern.test(String(runId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId ve runId gerekli." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT id, status FROM autonomy_runs WHERE id = $1 AND business_id = $2 FOR UPDATE",
      [runId, businessId],
    );
    if (!found.rows[0]) {
      await client.query("ROLLBACK");
      return { status: 404, body: { error: "Otonom çalışma döngüsü bulunamadı." } };
    }
    if (found.rows[0].status !== "running") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Yalnızca çalışan döngü duraklatılabilir.", currentStatus: found.rows[0].status } };
    }
    await client.query("UPDATE autonomy_runs SET status = 'paused' WHERE id = $1", [runId]);
    const released = await client.query(
      "UPDATE autonomy_tasks SET status = 'queued', lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = now() WHERE run_id = $1 AND status = 'leased' RETURNING id",
      [runId],
    );
    await client.query(
      "INSERT INTO audit_events (business_id, actor_type, event_type, details) VALUES ($1, 'user', 'autonomy.run.paused', $2::jsonb)",
      [businessId, JSON.stringify({ runId, releasedLeases: released.rows.length })],
    );
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, runId, status: "paused", releasedLeases: released.rows.length } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function resumeAutonomyRun({ pool, businessId, runId }) {
  if (!uuidPattern.test(String(businessId || "")) || !uuidPattern.test(String(runId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId ve runId gerekli." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      "UPDATE autonomy_runs SET status = 'running', started_at = COALESCE(started_at, now()), finished_at = NULL WHERE id = $1 AND business_id = $2 AND status = 'paused' RETURNING id, status",
      [runId, businessId],
    );
    if (!updated.rows[0]) {
      const found = await client.query("SELECT status FROM autonomy_runs WHERE id = $1 AND business_id = $2", [runId, businessId]);
      await client.query("ROLLBACK");
      return found.rows[0]
        ? { status: 409, body: { error: "Yalnızca duraklatılmış döngü devam ettirilebilir.", currentStatus: found.rows[0].status } }
        : { status: 404, body: { error: "Otonom çalışma döngüsü bulunamadı." } };
    }
    await client.query(
      "INSERT INTO audit_events (business_id, actor_type, event_type, details) VALUES ($1, 'user', 'autonomy.run.resumed', $2::jsonb)",
      [businessId, JSON.stringify({ runId })],
    );
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, runId, status: "running" } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
