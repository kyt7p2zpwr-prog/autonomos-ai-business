import test from "node:test";
import assert from "node:assert/strict";
import { claimLocalAiJob, completeLocalAiJob, failLocalAiJob, verifyLocalAiLease } from "../ai/local-worker-service.js";

const jobId = "11111111-1111-4111-8111-111111111111";
const leaseToken = "22222222-2222-4222-8222-222222222222";
const businessId = "33333333-3333-4333-8333-333333333333";

test("claims one queued job under a short lease", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("UPDATE ai_worker_jobs SET status = 'queued'") || sql.includes("UPDATE ai_worker_jobs SET status = 'failed'")) return { rows: [] };
      if (sql.includes("SELECT id, business_id, agent_id, job_type")) return { rows: [{ id: jobId, business_id: businessId, agent_id: null, job_type: "business_proposal", payload: { messages: [] }, attempts: 0 }] };
      if (sql.includes("UPDATE ai_worker_jobs") && sql.includes("RETURNING id")) return { rows: [{ id: jobId, business_id: businessId, agent_id: null, job_type: "business_proposal", payload: { messages: [] }, attempts: 1, lease_expires_at: "later" }] };
      throw new Error("Unexpected query");
    },
    release() {},
  };
  const pool = { async connect() { return client; } };
  const result = await claimLocalAiJob({ pool, workerId: "test-worker-01" });
  assert.equal(result.status, 200);
  assert.equal(result.body.job.id, jobId);
  assert.match(result.body.job.leaseToken, /^[0-9a-f-]{36}$/);
  assert.ok(calls.some(call => call.sql.includes("SKIP LOCKED")));
});

test("rejects malformed worker identity", async () => {
  const result = await claimLocalAiJob({ pool: {}, workerId: "x" });
  assert.equal(result.status, 400);
});

test("completes only a matching active lease", async () => {
  const pool = { async query(sql, params) {
    assert.match(sql, /lease_expires_at > now\(\)/);
    assert.equal(params[0], jobId);
    return { rows: [{ id: jobId, business_id: businessId, agent_id: null, payload: {} }] };
  } };
  const result = await completeLocalAiJob({ pool, jobId, leaseToken, result: { content: "{\"ok\":true}", model: "qwen2.5:3b" } });
  assert.equal(result.status, 200);
});

test("rejects stale or mismatched lease tokens", async () => {
  const pool = { async query() { return { rows: [] }; } };
  const result = await completeLocalAiJob({ pool, jobId, leaseToken, result: { content: "{}" } });
  assert.equal(result.status, 409);
  assert.equal(await verifyLocalAiLease({ pool, jobId, leaseToken }), false);
});

test("requeues failed jobs until retry limit is reached", async () => {
  const pool = { async query(sql) {
    assert.match(sql, /attempts >= 3/);
    return { rows: [{ id: jobId, status: "queued" }] };
  } };
  const result = await failLocalAiJob({ pool, jobId, leaseToken, error: "temporary" });
  assert.equal(result.status, 200);
  assert.equal(result.body.job.status, "queued");
});
