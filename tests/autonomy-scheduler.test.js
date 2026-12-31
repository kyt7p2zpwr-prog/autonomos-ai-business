import test from "node:test";
import assert from "node:assert/strict";
import { setAutonomySchedule, runDueAutonomySchedules } from "../agents/autonomy-scheduler.js";

const businessId = "11111111-1111-4111-8111-111111111111";

test("rejects invalid schedule settings without touching the database", async () => {
  let called = false;
  const pool = { async query() { called = true; return { rows: [] }; } };
  const result = await setAutonomySchedule({ pool, businessId: "bad", enabled: true, intervalHours: 24 });
  assert.equal(result.status, 400);
  assert.equal(called, false);
  const invalidInterval = await setAutonomySchedule({ pool, businessId, enabled: true, intervalHours: 0 });
  assert.equal(invalidInterval.status, 400);
});

test("does not enqueue recurring cycles while no trusted worker is online", async () => {
  let connectionRequested = false;
  const pool = {
    async query(sql) {
      assert.match(sql, /autonomy_workers/);
      return { rows: [] };
    },
    async connect() { connectionRequested = true; throw new Error("must not claim schedules"); },
  };
  const result = await runDueAutonomySchedules({ pool, now: new Date("2026-12-31T00:00:00.000Z") });
  assert.equal(result.started, 0);
  assert.equal(result.skipped, "no_online_worker");
  assert.equal(connectionRequested, false);
});
