import { Pool } from "pg";
import { secretJson } from "./aws.js";
import { PgControlStore } from "./database.js";
import { stripeBilling } from "./billing.js";
import { required } from "./factory.js";
import type { Subscription } from "./domain.js";
export async function reconcileBilling() {
  const database = await secretJson(required("DATABASE_SECRET_ARN"));
  const secrets = await secretJson(required("CONTROL_SECRET_ARN"));
  const pool = new Pool({
    host: required("DATABASE_HOST"),
    database: "matano",
    user: database.username,
    password: database.password,
    ssl: true,
    max: 2,
  });
  const store = new PgControlStore(pool);
  const billing = stripeBilling(
    secrets.stripeKey,
    secrets.webhookSecret,
    required("STRIPE_PRICE_ID"),
    required("PORTAL_ORIGIN"),
  );
  const deadline = Date.now() + 30000;
  try {
    const customers = (
      await pool.query("SELECT tenant_id,customer_id FROM platform_customers ORDER BY reconciled_at LIMIT 20")
    ).rows;
    for (const row of customers) {
      if (Date.now() > deadline) break;
      await store.system(row.tenant_id, async (docs) => {
        const old = await docs.get<Subscription>("subscription", "current");
        const current = await billing.current(row.customer_id);
        await docs.put("subscription", "current", {
          ...current,
          overdueSince: current.status === "past_due" ? (old?.overdueSince ?? Date.now()) : null,
        });
      });
      await pool.query("UPDATE platform_customers SET reconciled_at=now() WHERE customer_id=$1", [
        row.customer_id,
      ]);
    }
  } finally {
    await pool.end();
  }
}
