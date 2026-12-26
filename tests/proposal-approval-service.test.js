import test from "node:test";
import assert from "node:assert/strict";
import { listRealAgentProposals, decideRealAgentProposal } from "../agents/proposal-approval-service.js";

const businessId = "11111111-1111-4111-8111-111111111111";
const proposalId = "33333333-3333-4333-8333-333333333333";

function mockPool({ status = "pending", exists = true } = {}) {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("FOR UPDATE OF aa")) return { rows: exists ? [{ id: proposalId, business_id: businessId, status, workspace_id: "workspace-id" }] : [] };
      if (sql.includes("UPDATE action_approvals")) return { rows: [{ id: proposalId, business_id: businessId, action_type: "marketing_copy", payload: {}, risk_level: "low", status: params[1], approved_at: params[1] === "approved" ? "now" : null, created_at: "now" }] };
      if (sql.includes("INSERT INTO audit_events")) return { rows: [] };
      throw new Error("Unexpected client query: " + sql);
    },
    release() {},
  };
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [{ id: proposalId, business_id: businessId, status: "pending" }] };
    },
    async connect() { return client; },
  };
}

test("lists pending proposals for a valid business", async () => {
  const pool = mockPool();
  const result = await listRealAgentProposals({ pool, businessId });
  assert.equal(result.status, 200);
  assert.equal(result.body.proposals.length, 1);
  assert.match(pool.calls[0].sql, /aa.status = \$2/);
});

test("rejects invalid business id before querying", async () => {
  const pool = mockPool();
  const result = await listRealAgentProposals({ pool, businessId: "bad" });
  assert.equal(result.status, 400);
  assert.equal(pool.calls.length, 0);
});

test("approval updates pending state and writes audit event without execution", async () => {
  const pool = mockPool();
  const result = await decideRealAgentProposal({ pool, proposalId, decision: "approved", reason: "Reviewed" });
  assert.equal(result.status, 200);
  assert.equal(result.body.proposal.status, "approved");
  assert.equal(result.body.execution.performed, false);
  assert.ok(pool.calls.some(call => call.sql.includes("INSERT INTO audit_events")));
  assert.ok(pool.calls.some(call => call.sql === "COMMIT"));
});

test("rejects an already-final proposal and rolls back", async () => {
  const pool = mockPool({ status: "rejected" });
  const result = await decideRealAgentProposal({ pool, proposalId, decision: "approved" });
  assert.equal(result.status, 409);
  assert.ok(pool.calls.some(call => call.sql === "ROLLBACK"));
  assert.ok(!pool.calls.some(call => call.sql.includes("INSERT INTO audit_events")));
});

test("returns not found for an unknown proposal", async () => {
  const pool = mockPool({ exists: false });
  const result = await decideRealAgentProposal({ pool, proposalId, decision: "rejected" });
  assert.equal(result.status, 404);
});

test("validates decision and proposal identifier", async () => {
  const pool = mockPool();
  assert.equal((await decideRealAgentProposal({ pool, proposalId: "bad", decision: "approved" })).status, 400);
  assert.equal((await decideRealAgentProposal({ pool, proposalId, decision: "execute" })).status, 400);
});
