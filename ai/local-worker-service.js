import { randomUUID } from "node:crypto";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function enqueueLocalAiJob({ pool, businessId, agentId, messages }) {
  const result = await pool.query(
    `INSERT INTO ai_worker_jobs (business_id, agent_id, job_type, payload, status)
     VALUES ($1, $2, 'business_proposal', $3::jsonb, 'queued')
     RETURNING id, status, created_at`,
    [businessId, agentId, JSON.stringify({ messages })],
  );
  return result.rows[0];
}

export async function claimLocalAiJob({ pool, workerId }) {
  if (typeof workerId !== "string" || !/^[a-zA-Z0-9._-]{3,80}$/.test(workerId)) {
    return { status: 400, body: { error: "Geçerli workerId gerekli." } };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE ai_worker_jobs SET status = 'queued', lease_token = NULL, lease_expires_at = NULL
       WHERE status = 'leased' AND lease_expires_at < now() AND attempts < 3`,
    );
    await client.query(
      `UPDATE ai_worker_jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL,
         last_error = COALESCE(last_error, 'lease_expired_retry_limit'), updated_at = now()
       WHERE status = 'leased' AND lease_expires_at < now() AND attempts >= 3`,
    );
    const found = await client.query(
      `SELECT id, business_id, agent_id, job_type, payload, attempts
       FROM ai_worker_jobs WHERE status = 'queued' AND attempts < 3
       ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    const job = found.rows[0];
    if (!job) {
      await client.query("COMMIT");
      return { status: 200, body: { ok: true, job: null } };
    }
    const leaseToken = randomUUID();
    const updated = await client.query(
      `UPDATE ai_worker_jobs
       SET status = 'leased', lease_token = $2, lease_owner = $3,
           lease_expires_at = now() + interval '90 seconds',
           attempts = attempts + 1, updated_at = now()
       WHERE id = $1
       RETURNING id, business_id, agent_id, job_type, payload, attempts, lease_expires_at`,
      [job.id, leaseToken, workerId],
    );
    await client.query("COMMIT");
    return { status: 200, body: { ok: true, job: { ...updated.rows[0], leaseToken } } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function completeLocalAiJob({ pool, jobId, leaseToken, result }) {
  if (!uuidPattern.test(String(jobId || "")) || !uuidPattern.test(String(leaseToken || ""))) {
    return { status: 400, body: { error: "Geçerli jobId ve leaseToken gerekli." } };
  }
  if (!result || typeof result.content !== "string" || result.content.length < 2 || result.content.length > 24_000) {
    return { status: 400, body: { error: "Model sonucu geçersiz veya sınır dışında." } };
  }
  const updated = await pool.query(
    `UPDATE ai_worker_jobs SET status = 'completed', result = $3::jsonb,
       lease_token = NULL, lease_expires_at = NULL, updated_at = now()
     WHERE id = $1 AND lease_token = $2 AND status = 'leased'
       AND lease_expires_at > now()
     RETURNING id, business_id, agent_id, payload`,
    [jobId, leaseToken, JSON.stringify({ content: result.content, model: String(result.model || "local-ollama").slice(0, 100) })],
  );
  if (!updated.rows[0]) return { status: 409, body: { error: "Görev kiralaması geçersiz, süresi dolmuş veya daha önce tamamlanmış." } };
  return { status: 200, body: { ok: true, jobId, status: "completed" } };
}

export async function failLocalAiJob({ pool, jobId, leaseToken, error }) {
  if (!uuidPattern.test(String(jobId || "")) || !uuidPattern.test(String(leaseToken || ""))) {
    return { status: 400, body: { error: "Geçerli jobId ve leaseToken gerekli." } };
  }
  const result = await pool.query(
    `UPDATE ai_worker_jobs SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'queued' END,
       last_error = $3, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
     WHERE id = $1 AND lease_token = $2 AND status = 'leased'
     RETURNING id, status`,
    [jobId, leaseToken, String(error || "worker_failed").slice(0, 500)],
  );
  if (!result.rows[0]) return { status: 409, body: { error: "Görev kiralaması geçersiz veya süresi dolmuş." } };
  return { status: 200, body: { ok: true, job: result.rows[0] } };
}

export async function getLocalAiJob({ pool, jobId, businessId }) {
  if (!uuidPattern.test(String(jobId || "")) || !uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli jobId ve businessId gerekli." } };
  }
  const result = await pool.query(
    `SELECT id, status, result, last_error, created_at, updated_at
     FROM ai_worker_jobs WHERE id = $1 AND business_id = $2`,
    [jobId, businessId],
  );
  if (!result.rows[0]) return { status: 404, body: { error: "AI görevi bulunamadı." } };
  return { status: 200, body: { ok: true, job: result.rows[0] } };
}

export async function verifyLocalAiLease({ pool, jobId, leaseToken }) {
  if (!uuidPattern.test(String(jobId || "")) || !uuidPattern.test(String(leaseToken || ""))) return false;
  const result = await pool.query(
    `SELECT id, business_id FROM ai_worker_jobs
     WHERE id = $1 AND lease_token = $2 AND status = 'leased'
       AND lease_expires_at > now()`,
    [jobId, leaseToken],
  );
  return result.rows[0] || null;
}
