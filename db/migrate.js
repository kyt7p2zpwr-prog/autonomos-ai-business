import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, dbConfigured } from "./client.js";

if (!dbConfigured || !pool) {
  console.error("DATABASE_URL is not configured. Migration was not run.");
  process.exitCode = 1;
} else {
  let client;
  try {
    const root = path.dirname(fileURLToPath(import.meta.url));
    const schema = await readFile(path.join(root, "schema.sql"), "utf8");
    client = await pool.connect();
    await client.query("SELECT pg_advisory_lock(742025)");
    try {
      await client.query("BEGIN");
      await client.query(schema);
      await client.query("COMMIT");
      console.log("JARVIS PostgreSQL schema applied successfully.");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      await client.query("SELECT pg_advisory_unlock(742025)");
    }
  } catch (error) {
    console.error("Database migration failed:", error.message);
    process.exitCode = 1;
  } finally {
    client?.release();
    await pool.end();
  }
}
