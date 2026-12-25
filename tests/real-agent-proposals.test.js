import test from "node:test";
import assert from "node:assert/strict";
import { createRealAgentProposal } from "../agents/real-proposal-service.js";

const businessId = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";

function mockPool({ business = true, agent = true } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("FROM businesses WHERE")) return { rows: business ? [{ id: businessId, workspace_id: "ws", name: "Small shop", legal_status: "registered", status: "research", description: "Local business" }] : [] };
      if (sql.includes("FROM agents WHERE")) return { rows: agent ? [{ id: agentId, role: "Pazarlama ajanı", policy: {} }] : [] };
      if (sql.includes("INSERT INTO action_approvals")) return { rows: [{ id: "approval-id", business_id: businessId, agent_id: agentId, action_type: params[2], payload: JSON.parse(params[3]), risk_level: params[4], status: "pending", created_at: "now" }] };
      throw new Error("Unexpected query");
    },
  };
}

const inference = async () => ({
  model: "test-local",
  content: JSON.stringify({
    title: "Test proposal",
    rationale: "A cautious test proposal rationale.",
    actionType: "marketing_copy",
    payload: { channel: "draft only", text: "draft content" },
    riskLevel: "low",
    estimatedCostMinor: 0,
  }),
});

test("creates a persisted pending proposal without execution", async () => {
  const pool = mockPool();
  const result = await createRealAgentProposal({ pool, businessId, brief: "Draft a low-cost marketing idea.", inference });
  assert.equal(result.status, 201);
  assert.equal(result.body.proposal.status, "pending");
  assert.equal(result.body.execution.performed, false);
  assert.equal(result.body.execution.requiresAdministratorApproval, true);
  assert.equal(pool.calls.length, 3);
  assert.match(pool.calls[2].sql, /INSERT INTO action_approvals/);
});

test("rejects invalid business identifiers before inference", async () => {
  const pool = mockPool();
  const result = await createRealAgentProposal({ pool, businessId: "invalid", brief: "Create a useful business proposal.", inference });
  assert.equal(result.status, 400);
  assert.equal(pool.calls.length, 0);
});

test("returns not found for an absent business", async () => {
  const pool = mockPool({ business: false });
  const result = await createRealAgentProposal({ pool, businessId, brief: "Create a useful business proposal.", inference });
  assert.equal(result.status, 404);
  assert.equal(pool.calls.length, 1);
});

test("rejects unsafe or invalid model proposal schemas", async () => {
  const pool = mockPool();
  const badInference = async () => ({ model: "test", content: JSON.stringify({
    title: "Proposal", rationale: "This is enough rationale.", actionType: "send_payment",
    payload: {}, riskLevel: "low", estimatedCostMinor: 0,
  }) });
  const result = await createRealAgentProposal({ pool, businessId, brief: "Create a useful business proposal.", inference: badInference });
  assert.equal(result.status, 502);
  assert.equal(pool.calls.length, 2);
});
