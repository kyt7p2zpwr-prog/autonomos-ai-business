import test from "node:test";
import assert from "node:assert/strict";
import { createDatabaseReadiness } from "../db/readiness.js";

test("retries schema initialization after a transient startup failure", async () => {
  let attempts = 0;
  const readiness = createDatabaseReadiness({
    dbConfigured: true,
    pool: {},
    migrate: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("database temporarily unavailable");
    },
  });

  assert.equal(await readiness.ensureReady(), false);
  assert.equal(readiness.isReady, false);
  assert.equal(await readiness.ensureReady(), true);
  assert.equal(readiness.isReady, true);
  assert.equal(attempts, 2);
});

test("shares concurrent migration attempts and runs the migration only once", async () => {
  let attempts = 0;
  let release;
  const readiness = createDatabaseReadiness({
    dbConfigured: true,
    pool: {},
    migrate: async () => {
      attempts += 1;
      await new Promise(resolve => { release = resolve; });
    },
  });

  const first = readiness.ensureReady();
  const second = readiness.ensureReady();
  await Promise.resolve();
  assert.equal(attempts, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(attempts, 1);
});


test("throttles repeated migration attempts during a database outage", async () => {
  let attempts = 0;
  let currentTime = 1000;
  const readiness = createDatabaseReadiness({
    dbConfigured: true,
    pool: {},
    retryDelayMs: 5000,
    now: () => currentTime,
    migrate: async () => {
      attempts += 1;
      throw new Error("database unavailable");
    },
  });

  assert.equal(await readiness.ensureReady(), false);
  assert.equal(await readiness.ensureReady(), false);
  assert.equal(attempts, 1);
  currentTime += 5000;
  assert.equal(await readiness.ensureReady(), false);
  assert.equal(attempts, 2);
});

test("does not attempt migrations without a configured database", async () => {
  let attempts = 0;
  const readiness = createDatabaseReadiness({
    dbConfigured: false,
    pool: null,
    migrate: async () => { attempts += 1; },
  });
  assert.equal(await readiness.ensureReady(), false);
  assert.equal(attempts, 0);
});
