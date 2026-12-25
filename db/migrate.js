import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, dbConfigured } from "./client.js";

export async function migrateDatabase() {
  if (!dbConfigured || !pool) throw new Error("DATABASE_URL is not configured.");
  const root = path.dirname(fileURLToPath(import.meta.url));
  const schema = await readFile(path.join(root, "schema.sql"), "utf8");
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(742025)");
    try {
      await client.query("BEGIN");
      await client.query(schema);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      await client.query("SELECT pg_advisory_unlock(742025)");
    }
  } finally {
    client.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await migrateDatabase();
    console.log("JARVIS PostgreSQL schema applied successfully.");
  } catch (error) {
    console.error("Database migration failed:", error.message);
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
