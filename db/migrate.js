import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, dbConfigured } from "./client.js";

if (!dbConfigured || !pool) {
  console.error("DATABASE_URL is not configured. Migration was not run.");
  process.exitCode = 1;
} else {
  try {
    const root = path.dirname(fileURLToPath(import.meta.url));
    const schema = await readFile(path.join(root, "schema.sql"), "utf8");
    await pool.query("SELECT pg_advisory_lock(742025)");
    try {
      await pool.query(schema);
      console.log("JARVIS PostgreSQL schema applied successfully.");
    } finally {
      await pool.query("SELECT pg_advisory_unlock(742025)");
    }
  } catch (error) {
    console.error("Database migration failed:", error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
