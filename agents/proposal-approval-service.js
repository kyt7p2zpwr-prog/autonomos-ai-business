const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function listRealAgentProposals({ pool, businessId, status = "pending" }) {
  if (!uuidPattern.test(String(businessId || ""))) {
    return { status: 400, body: { error: "Geçerli businessId gerekli." } };
  }
  if (!["pending", "approved", "rejected", "all"].includes(status)) {
    return { status: 400, body: { error: "Geçersiz öneri durumu." } };
  }
  const values = [businessId];
  const statusFilter = status === "all" ? "" : " AND aa.status = $2";
  if (status !== "all") values.push(status);
  const result = await pool.query(
    `SELECT aa.id, aa.business_id, aa.agent_id, a.role AS agent_role,
            aa.action_type, aa.payload, aa.risk_level, aa.status,
            aa.approved_at, aa.executed_at, aa.created_at
     FROM action_approvals aa
     LEFT JOIN agents a ON a.id = aa.agent_id
     WHERE aa.business_id = $1${statusFilter}
     ORDER BY aa.created_at DESC
     LIMIT 100`,
    values,
  );
  return { status: 200, body: { ok: true, proposals: result.rows } };
}

export async function decideRealAgentProposal({ pool, proposalId, decision, reason = "" }) {
  if (!uuidPattern.test(String(proposalId || ""))) {
    return { status: 400, body: { error: "Geçerli proposalId gerekli." } };
  }
  if (!["approved", "rejected"].includes(decision)) {
    return { status: 400, body: { error: "Karar approved veya rejected olmalı." } };
  }
  if (typeof reason !== "string" || reason.length > 1000) {
    return { status: 400, body: { error: "Karar notu en fazla 1000 karakter olabilir." } };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      `SELECT aa.id, aa.business_id, aa.status, b.workspace_id
       FROM action_approvals aa
       JOIN businesses b ON b.id = aa.business_id
       WHERE aa.id = $1
       FOR UPDATE OF aa`,
      [proposalId],
    );
    const proposal = found.rows[0];
    if (!proposal) {
      await client.query("ROLLBACK");
      return { status: 404, body: { error: "Öneri bulunamadı." } };
    }
    if (proposal.status !== "pending") {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Yalnızca bekleyen öneriler karara bağlanabilir.", currentStatus: proposal.status } };
    }

    const updated = await client.query(
      `UPDATE action_approvals
       SET status = $2, approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE NULL END
       WHERE id = $1 AND status = 'pending'
       RETURNING id, business_id, action_type, payload, risk_level, status, approved_at, created_at`,
      [proposalId, decision],
    );
    if (!updated.rows[0]) {
      await client.query("ROLLBACK");
      return { status: 409, body: { error: "Öneri başka bir işlem tarafından güncellendi." } };
    }

    await client.query(
      `INSERT INTO audit_events
       (workspace_id, business_id, actor_type, actor_id, event_type, details)
       VALUES ($1, $2, 'user', 'authenticated-session', $3, $4::jsonb)`,
      [
        proposal.workspace_id,
        proposal.business_id,
        decision === "approved" ? "agent_proposal.approved" : "agent_proposal.rejected",
        JSON.stringify({ proposalId, decision, reason: reason.trim(), executionPerformed: false }),
      ],
    );
    await client.query("COMMIT");
    return {
      status: 200,
      body: {
        ok: true,
        proposal: updated.rows[0],
        execution: { performed: false, requiresSeparateExecutionSystem: true },
      },
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
