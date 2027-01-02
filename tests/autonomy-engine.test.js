import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { startAutonomyRun, listAutonomyTasks, claimAutonomyTask, completeAutonomyTask, failAutonomyTask, pauseAutonomyRun, resumeAutonomyRun } from "../agents/autonomy-engine.js";

const businessId = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";
const runId = "33333333-3333-4333-8333-333333333333";
const taskId = "44444444-4444-4444-8444-444444444444";
const leaseToken = "55555555-5555-4555-8555-555555555555";

function transactionalPool() {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes("FROM autonomy_runs WHERE idempotency_key")) return { rows: [] };
      if (sql.includes("FROM businesses WHERE")) return { rows: [{ id: businessId, workspace_id: "ws", name: "JARVIS", description: "Autonomous business", legal_status: "unregistered", status: "research" }] };
      if (sql.includes("FROM agents WHERE")) return { rows: [
        { id: agentId, role: "Founder / CEO" }, { id: "66666666-6666-4666-8666-666666666666", role: "Research" },
        { id: "77777777-7777-4777-8777-777777777777", role: "Product" }, { id: "88888888-8888-4888-8888-888888888888", role: "Growth" },
        { id: "99999999-9999-4999-8999-999999999999", role: "Sales" }, { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", role: "Finance / Compliance" },
      ] };
      if (sql.includes("INSERT INTO autonomy_runs")) return { rows: [{ id: runId, business_id: businessId, status: "running", trigger: "manual", created_at: "now" }] };
      if (sql.includes("RETURNING id") && sql.includes("INSERT INTO autonomy_tasks")) return { rows: [] };
      throw new Error("Unexpected query: " + sql);
    },
    async connect() {
      return {
        async query(sql, params = []) {
          calls.push({ sql, params });
          if (sql.includes("FROM autonomy_runs WHERE idempotency_key")) return { rows: [] };
          if (sql.includes("SELECT id, status FROM autonomy_runs")) return { rows: [{ id: runId, status: "running" }] };
          if (sql.includes("UPDATE autonomy_runs SET status = 'running'")) return { rows: [{ id: runId, status: "running" }] };
          if (sql.includes("UPDATE autonomy_tasks SET status = 'queued'")) return { rows: [{ id: taskId }] };
          if (sql.includes("FROM businesses WHERE")) return { rows: [{ id: businessId, workspace_id: "ws", name: "JARVIS", description: "Autonomous business", legal_status: "unregistered", status: "research" }] };
          if (sql.includes("FROM opportunities WHERE")) return { rows: [{ id: "opp-1", title: "Opportunity", problem: "Problem", target_customer: "SMB", evidence: [], estimated_cost_minor: 0, proposed_price_minor: 0, status: "research" }] };
          if (sql.includes("FROM products WHERE")) return { rows: [] };
          if (sql.includes("SELECT id FROM research_evidence")) return { rows: [] };
          if (sql.includes("FROM research_evidence")) return { rows: [{ id: "evidence-1", source_id: "ecb_press_releases", source_name: "ECB", publisher: "ECB", source_kind: "official_publication", title: "Rate decision", source_url: "https://www.ecb.europa.eu/press/pr/example.html", published_at: "2026-12-28T10:00:00Z", observed_at: "2026-12-28T12:00:00Z", excerpt: "Policy rate update" }] };
          if (sql.includes("SELECT count(*)::int AS order_count")) return { rows: [{ order_count: 0, paid_order_count: 0, fulfilled_order_count: 0, ledger_entry_count: 0 }] };
          if (sql.includes("FROM agents WHERE")) return { rows: [
            { id: agentId, role: "Founder / CEO" }, { id: "66666666-6666-4666-8666-666666666666", role: "Research" },
            { id: "77777777-7777-4777-8777-777777777777", role: "Product" }, { id: "88888888-8888-4888-8888-888888888888", role: "Growth" },
            { id: "99999999-9999-4999-8999-999999999999", role: "Sales" }, { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", role: "Finance / Compliance" },
          ] };
          if (sql.includes("INSERT INTO autonomy_runs")) return { rows: [{ id: runId, business_id: businessId, status: "running", trigger: "manual", created_at: "now" }] };
          if (sql.includes("INSERT INTO autonomy_tasks")) return { rows: [] };
          if (sql.includes("SELECT t.id, t.run_id, t.business_id")) return { rows: [{ id: taskId, run_id: runId, business_id: businessId, agent_id: agentId, task_type: "market_research", title: "Research", instructions: "Research", input: { opportunities: [] }, prior_results: [], attempts: 0 }] };
          if (sql.includes("UPDATE autonomy_tasks SET status = 'leased'")) return { rows: [{ id: taskId, run_id: runId, business_id: businessId, agent_id: agentId, task_type: "market_research", title: "Research", instructions: "Research", input: {}, attempts: 1, lease_expires_at: "later" }] };
          if (sql.includes("UPDATE autonomy_tasks SET status = 'completed'")) return { rows: [{ id: taskId, run_id: runId, business_id: businessId, task_type: "market_research" }] };
          if (sql.includes("UPDATE autonomy_tasks SET") && sql.includes("last_error = $3")) return { rows: [{
            id: taskId, run_id: runId, business_id: businessId, task_type: "market_research", status: "queued", attempts: 1
          }] };
          if (sql.includes("count(*) FILTER")) return { rows: [{ completed: 7, failed: 0, blocked: 0, waiting: 0 }] };
          if (sql.includes("count(*)::int")) return { rows: [{ count: 0 }] };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

test("starts an idempotent multi-role autonomous run without external side effects", async () => {
  const pool = transactionalPool();
  const result = await startAutonomyRun({ pool, businessId, idempotencyKey: "manual-run-0001" });
  assert.equal(result.status, 201);
  assert.equal(result.body.taskCount, 7);
  assert.equal(result.body.externalActionsPerformed, false);
  assert.equal(pool.calls.filter(call => call.sql.includes("INSERT INTO autonomy_tasks")).length, 7);
  const evidenceQuery = pool.calls.find(call => call.sql.includes("FROM research_evidence"));
  assert.match(evidenceQuery.sql, /PARTITION BY source_id/);
  const taskCalls = pool.calls.filter(call => call.sql.includes("INSERT INTO autonomy_tasks"));
  const taskInput = JSON.parse(taskCalls[0].params[6]);
  assert.equal(taskInput.researchEvidence[0].id, "evidence-1");
  assert.match(taskInput.operatingPrinciples.objective, /do not default to conventional e-commerce/);
  assert.match(taskInput.operatingPrinciples.truthPolicy, /Virtual money is never real revenue/);
  assert.ok(taskInput.operatingPrinciples.revenueModels.includes("affiliate_or_commission"));
  assert.ok(taskCalls.some(call => call.params[5].includes("fiziksel ürün ya da klasik e-ticaret varsayma")));
  assert.ok(pool.calls.some(call => call.sql.includes("FROM autonomy_learning_records")));
  assert.match(taskInput.learningPolicy, /Never convert forecasts/);
});

test("rejects malformed business identifiers and missing idempotency keys", async () => {
  const pool = transactionalPool();
  assert.equal((await startAutonomyRun({ pool, businessId: "bad", idempotencyKey: "manual-run-0001" })).status, 400);
  assert.equal((await startAutonomyRun({ pool, businessId, idempotencyKey: "x" })).status, 400);
  assert.equal(pool.calls.length, 0);
});

test("claims a queued task with a bounded lease", async () => {
  const pool = transactionalPool();
  const result = await claimAutonomyTask({ pool, workerId: "jarvis-worker-1" });
  assert.equal(result.status, 200);
  assert.equal(result.body.task.id, taskId);
  assert.equal(typeof result.body.task.leaseToken, "string");
  assert.ok(pool.calls.some(call => call.sql.includes("UPDATE autonomy_runs r")));
  const expiryAudit = pool.calls.find(call => call.sql.includes("autonomy.task.lease_expired"));
  assert.ok(expiryAudit);
  assert.match(expiryAudit.sql, /UPDATE autonomy_tasks/);
  assert.match(expiryAudit.sql, /'system'/);
  assert.match(expiryAudit.sql, /attempts >= 3/);
});

test("completes only a task with the matching active lease", async () => {
  const pool = transactionalPool();
  const result = await completeAutonomyTask({ pool, taskId, leaseToken, result: { content: "Evidence-based market analysis.", model: "local-ollama" } });
  assert.equal(result.status, 200);
  assert.equal(result.body.externalActionsPerformed, false);
  assert.deepEqual(result.body.runSummary, { completed: 7, failed: 0, blocked: 0, waiting: 0 });
  assert.ok(pool.calls.some(call => call.sql.includes("autonomy.task.completed")));
});


test("persists the terminal run state from explicit outcome counts", async () => {
  const pool = transactionalPool();
  await completeAutonomyTask({ pool, taskId, leaseToken, result: { content: "Analysis finished.", model: "local-ollama" } });
  const finalize = pool.calls.find(call => call.sql.includes("UPDATE autonomy_runs SET status = $2"));
  assert.ok(finalize);
  assert.equal(finalize.params[1], "completed");
});

test("requeues a failed worker task immediately while retry attempts remain", async () => {
  const pool = transactionalPool();
  const result = await failAutonomyTask({ pool, taskId, leaseToken, error: "Ollama timeout" });
  assert.equal(result.status, 200);
  assert.equal(result.body.task.status, "queued");
  assert.equal(result.body.retried, true);
  const update = pool.calls.find(call => call.sql.includes("UPDATE autonomy_tasks SET") && call.sql.includes("last_error = $3"));
  assert.ok(update);
  assert.match(update.sql, /attempts >= 3 THEN 'failed' ELSE 'queued'/);
  const audit = pool.calls.find(call => call.sql.includes("autonomy.task.failed"));
  assert.ok(audit);
  assert.match(audit.sql, /'system'/);
});

test("rejects a failed-task report with an expired or mismatched lease", async () => {
  const pool = transactionalPool();
  pool.connect = async () => ({
    async query(sql) {
      pool.calls.push({ sql });
      if (sql.includes("UPDATE autonomy_tasks SET") && sql.includes("last_error = $3")) return { rows: [] };
      return { rows: [] };
    },
    release() {},
  });
  const result = await failAutonomyTask({ pool, taskId, leaseToken, error: "timeout" });
  assert.equal(result.status, 409);
});

test("pauses a running cycle and releases active task leases", async () => {
  const pool = transactionalPool();
  const result = await pauseAutonomyRun({ pool, businessId, runId });
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "paused");
  assert.equal(result.body.releasedLeases, 1);
});

test("resumes only a paused cycle", async () => {
  const pool = transactionalPool();
  const result = await resumeAutonomyRun({ pool, businessId, runId });
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "running");
});

test("lists task status with parent run state for dashboard stop controls", async () => {
  const pool = transactionalPool();
  pool.query = async (sql, params = []) => {
    pool.calls.push({ sql, params });
    return { rows: [{ id: taskId, run_id: runId, run_status: "paused", task_type: "market_research" }] };
  };
  const result = await listAutonomyTasks({ pool, businessId });
  assert.equal(result.status, 200);
  assert.equal(result.body.tasks[0].run_status, "paused");
});

test("database schema permits every planned autonomy task type", async () => {
  const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../db/schema.sql");
  const schema = await readFile(schemaPath, "utf8");
  assert.match(schema, /'strategy_evaluation'/);
  assert.match(schema, /'finance_compliance_review'/);
});

test("stores agent analysis as unverified and rejects unvalidated evidence references", async () => {
  const pool = transactionalPool();
  const result = await completeAutonomyTask({
    pool, taskId, leaseToken,
    result: {
      content: "A possible customer segment is small businesses; this is a hypothesis.",
      model: "local-ollama",
      evidenceRefs: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "not-a-uuid"],
    },
  });
  assert.equal(result.status, 200);
  const learning = pool.calls.find(call => call.sql.includes("INSERT INTO autonomy_learning_records"));
  assert.ok(learning);
  assert.equal(learning.params[6], "unverified_analysis");
  assert.deepEqual(JSON.parse(learning.params[5]), []);
  assert.equal(learning.params[7], undefined);
});

test("learning records cannot be marked as verified outcomes by agent output", async () => {
  const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../db/schema.sql");
  const schema = await readFile(schemaPath, "utf8");
  assert.match(schema, /verified_outcome BOOLEAN NOT NULL DEFAULT false/);
  assert.match(schema, /verified_outcome = true AND verification_source IS NOT NULL/);
  assert.match(schema, /source_linked_analysis/);
});
