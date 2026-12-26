import { randomUUID } from "node:crypto";
import { requestChatCompletion } from "../ai/openai-compatible-client.js";
import { enqueueLocalAiJob } from "../ai/local-worker-service.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const allowedActionTypes = new Set(["product_research", "marketing_copy", "pricing_analysis", "expense_request"]);

function validateProposal(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { title, rationale, actionType, payload, riskLevel, estimatedCostMinor } = value;
  if (typeof title !== "string" || title.trim().length < 3 || title.length > 160) return null;
  if (typeof rationale !== "string" || rationale.trim().length < 10 || rationale.length > 3000) return null;
  if (!allowedActionTypes.has(actionType)) return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (!["low", "medium", "high"].includes(riskLevel)) return null;
  if (!Number.isSafeInteger(estimatedCostMinor) || estimatedCostMinor < 0) return null;
  return {
    title: title.trim(),
    rationale: rationale.trim(),
    actionType,
    payload,
    riskLevel,
    estimatedCostMinor,
  };
}

export async function createRealAgentProposal({ pool, businessId, brief, env = process.env, inference = requestChatCompletion, idempotencyKey = null }) {
  if (!uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  }
  if (typeof brief !== "string" || brief.trim().length < 10 || brief.trim().length > 4000) {
    return { status: 400, body: { error: "En az 10, en fazla 4000 karakterlik iş hedefi gerekli." } };
  }

  const businessResult = await pool.query(
    "SELECT id, workspace_id, name, legal_status, status, description FROM businesses WHERE id = $1",
    [businessId],
  );
  const business = businessResult.rows[0];
  if (!business) return { status: 404, body: { error: "İşletme bulunamadı." } };

  const agentsResult = await pool.query(
    "SELECT id, role, policy FROM agents WHERE business_id = $1 AND status = 'active' ORDER BY created_at ASC LIMIT 1",
    [businessId],
  );
  const agent = agentsResult.rows[0];
  if (!agent) return { status: 409, body: { error: "İşletme için aktif ajan rol kaydı bulunamadı." } };

  const system = [
    "You are JARVIS, an AI business proposal analyst. Use only the supplied real business context and user brief.",
    "Create one cautious, actionable proposal; do not claim external research, customer contact, execution, revenue, or payment occurred.",
    "The proposal is only a draft for administrator approval. Do not include secrets, personal data, or instructions to bypass approval.",
    "Output valid JSON only with keys: title, rationale, actionType, payload, riskLevel, estimatedCostMinor.",
    "actionType must be one of product_research, marketing_copy, pricing_analysis, expense_request.",
    "estimatedCostMinor is an integer amount in TRY kuruş; default to 0 when unknown. Never fabricate financial evidence.",
    "riskLevel must be low, medium, or high.",
  ].join(" ");

  const messages = [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify({ business, agentRole: agent.role, brief: brief.trim() }) },
  ];

  if (env.AI_WORKER_TOKEN) {
    const job = await enqueueLocalAiJob({ pool, businessId, agentId: agent.id, messages });
    return {
      status: 202,
      body: {
        ok: true,
        job,
        execution: { performed: false, requiresAdministratorApproval: true },
        inference: "local_worker_pending",
      },
    };
  }

  const modelResult = await inference({
    env,
    messages,
    temperature: 0.2,
    timeoutMs: 30_000,
  });

  let raw;
  try { raw = JSON.parse(modelResult.content); } catch {
    return { status: 502, body: { error: "AI sağlayıcısı geçerli JSON önerisi döndürmedi." } };
  }
  const proposal = validateProposal(raw);
  if (!proposal) return { status: 502, body: { error: "AI önerisi doğrulama şemasından geçemedi." } };

  if (idempotencyKey) {
    const existing = await pool.query(
      "SELECT id, business_id, agent_id, action_type, payload, risk_level, status, created_at FROM action_approvals WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    if (existing.rows[0]) {
      return {
        status: 201,
        body: {
          ok: true,
          proposal: existing.rows[0],
          execution: { performed: false, requiresAdministratorApproval: true },
          model: modelResult.model,
        },
      };
    }
  }

  const result = await pool.query(
    `INSERT INTO action_approvals
       (business_id, agent_id, action_type, payload, risk_level, status, idempotency_key)
     VALUES ($1, $2, $3, $4::jsonb, $5, 'pending', $6)
     RETURNING id, business_id, agent_id, action_type, payload, risk_level, status, created_at`,
    [
      businessId,
      agent.id,
      proposal.actionType,
      JSON.stringify({
        title: proposal.title,
        rationale: proposal.rationale,
        details: proposal.payload,
        estimatedCostMinor: proposal.estimatedCostMinor,
        currency: "TRY",
        executionAllowed: false,
      }),
      proposal.riskLevel,
      idempotencyKey || randomUUID(),
    ],
  );

  return {
    status: 201,
    body: {
      ok: true,
      proposal: result.rows[0],
      execution: { performed: false, requiresAdministratorApproval: true },
      model: modelResult.model,
    },
  };
}
