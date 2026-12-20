import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { secretJson } from "./aws.js";
import { required } from "./factory.js";
export async function handler(event: { RequestType: string }) {
  if (event.RequestType === "Delete") return { PhysicalResourceId: "matano-platform-schema" };
  const admin = await secretJson(required("DATABASE_ADMIN_SECRET_ARN"));
  const app = await secretJson(required("DATABASE_SECRET_ARN"));
  const pool = new Pool({
    host: required("DATABASE_HOST"),
    database: "matano",
    user: admin.username,
    password: admin.password,
    ssl: true,
    max: 1,
  });
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("CREATE TABLE IF NOT EXISTS platform_migrations(id text PRIMARY KEY)");
    await db.query("LOCK TABLE platform_migrations IN EXCLUSIVE MODE");
    if (!(await db.query("SELECT 1 FROM platform_migrations WHERE id='001'")).rowCount) {
      await db.query(await readFile(new URL("./001_control.sql", import.meta.url), "utf8"));
      await db.query("INSERT INTO platform_migrations VALUES ('001')");
    }
    // Identifier is fixed; pg does not parameterize CREATE ROLE passwords.
    const password = String(app.password).replace(/'/g, "''");
    if (!(await db.query("SELECT 1 FROM pg_roles WHERE rolname='matano_app'")).rowCount)
      await db.query(`CREATE ROLE matano_app LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS`);
    await db.query("GRANT USAGE ON SCHEMA public TO matano_app");
    await db.query(
      "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_records,platform_directory,platform_memberships,platform_installations,platform_customers,platform_webhooks TO matano_app",
    );
    await db.query("COMMIT");
    return { PhysicalResourceId: "matano-platform-schema" };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
    await pool.end();
  }
}
