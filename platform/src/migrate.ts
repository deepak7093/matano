import { readFile } from "node:fs/promises";
import { Pool } from "pg";
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = await pool.connect();
try {
  await db.query("BEGIN");
  await db.query("CREATE TABLE IF NOT EXISTS platform_migrations (id text PRIMARY KEY)");
  await db.query("LOCK TABLE platform_migrations IN EXCLUSIVE MODE");
  if (!(await db.query("SELECT 1 FROM platform_migrations WHERE id='001'")).rowCount) {
    await db.query(await readFile(new URL("../migrations/001_control.sql", import.meta.url), "utf8"));
    await db.query("INSERT INTO platform_migrations VALUES ('001')");
  }
  await db.query("COMMIT");
} catch (e) {
  await db.query("ROLLBACK");
  throw e;
} finally {
  db.release();
  await pool.end();
}
