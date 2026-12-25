import pg from "pg";

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL || "";

export const dbConfigured = Boolean(connectionString);
export const pool = dbConfigured
  ? new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: "jarvis-ai-business"
    })
  : null;

if (pool) {
  pool.on("error", error => {
    console.error("Database idle-client error:", error.message);
  });
}
