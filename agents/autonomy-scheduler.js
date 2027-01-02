import { startAutonomyRun } from "./autonomy-engine.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function setAutonomySchedule({ pool, businessId, enabled, intervalHours = 24 }) {
  if (!uuidPattern.test(String(businessId || "")) || typeof enabled !== "boolean" ||
      !Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 168) {
    return { status: 400, body: { error: "Geçerli businessId, enabled ve 1-168 saat arası intervalHours gerekli." } };
  }
  const business = await pool.query("SELECT id, status FROM businesses WHERE id = $1", [businessId]);
  if (!business.rows[0]) return { status: 404, body: { error: "Şirket bulunamadı." } };
  if (enabled && ["paused", "closed"].includes(business.rows[0].status)) {
    return { status: 409, body: { error: "Duraklatılmış veya kapatılmış şirket için zamanlayıcı etkinleştirilemez." } };
  }
  const result = await pool.query(
    `INSERT INTO autonomy_schedules (business_id, enabled, interval_hours, next_run_at, lease_until, updated_at)
     VALUES ($1, $2, $3, CASE WHEN $2 THEN now() + make_interval(hours => $3) ELSE NULL END, NULL, now())
     ON CONFLICT (business_id) DO UPDATE SET enabled = EXCLUDED.enabled,
       interval_hours = EXCLUDED.interval_hours,
       next_run_at = CASE WHEN EXCLUDED.enabled THEN now() + make_interval(hours => EXCLUDED.interval_hours) ELSE NULL END,
       lease_until = NULL, last_error = NULL, updated_at = now()
     RETURNING business_id, enabled, interval_hours, next_run_at, last_run_at, last_error`,
    [businessId, enabled, intervalHours],
  );
  return { status: 200, body: { ok: true, schedule: result.rows[0] } };
}

export async function runDueAutonomySchedules({ pool, now = new Date(), limit = 10 }) {
  const timestamp = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(timestamp.getTime())) throw new Error("Invalid scheduler timestamp.");
  const workers = await pool.query(
    "SELECT 1 FROM autonomy_workers WHERE last_seen_at > $1::timestamptz - interval '90 seconds' LIMIT 1",
    [timestamp],
  );
  if (!workers.rows.length) return { ok: true, started: 0, skipped: "no_online_worker" };

  const client = await pool.connect();
  let due = [];
  try {
    await client.query("BEGIN");
    const selected = await client.query(
      `SELECT s.business_id, s.interval_hours, s.next_run_at
       FROM autonomy_schedules s JOIN businesses b ON b.id = s.business_id
       WHERE s.enabled = true AND s.next_run_at <= $1
         AND (s.lease_until IS NULL OR s.lease_until < $1)
         AND b.status NOT IN ('paused','closed')
       ORDER BY s.next_run_at ASC LIMIT $2
       FOR UPDATE OF s SKIP LOCKED`,
      [timestamp, Math.max(1, Math.min(50, limit))],
    );
    due = selected.rows;
    for (const schedule of due) {
      await client.query(
        "UPDATE autonomy_schedules SET lease_until = $2::timestamptz + interval '2 minutes', updated_at = now() WHERE business_id = $1",
        [schedule.business_id, timestamp],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const outcomes = [];
  for (const schedule of due) {
    const dueAt = new Date(schedule.next_run_at).toISOString();
    const idempotencyKey = `schedule:${schedule.business_id}:${dueAt}`;
    try {
      const result = await startAutonomyRun({
        pool, businessId: schedule.business_id, trigger: "scheduled", idempotencyKey,
      });
      if (result.status >= 400) throw new Error(result.body?.error || "scheduled_run_rejected");
      await pool.query(
        `UPDATE autonomy_schedules SET next_run_at = $2::timestamptz + make_interval(hours => interval_hours),
           last_run_at = $2, lease_until = NULL, last_error = NULL, updated_at = now()
         WHERE business_id = $1`,
        [schedule.business_id, timestamp],
      );
      outcomes.push({ businessId: schedule.business_id, run: result.body.run, reused: Boolean(result.body.reused) });
    } catch (error) {
      await pool.query(
        "UPDATE autonomy_schedules SET lease_until = NULL, last_error = $2, updated_at = now() WHERE business_id = $1",
        [schedule.business_id, String(error.message || "scheduler_error").slice(0, 500)],
      );
      outcomes.push({ businessId: schedule.business_id, error: String(error.message || "scheduler_error") });
    }
  }
  return { ok: true, started: outcomes.filter(item => item.run).length, outcomes };
}
