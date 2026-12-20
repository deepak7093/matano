import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { Problem, type ControlStore, type Documents, type Role, type TenantScope } from "./domain.js";

export class PgDocuments implements Documents {
  constructor(
    private db: PoolClient,
    private tenantId: string,
  ) {}
  async get<T>(kind: string, id: string): Promise<T | undefined> {
    const r = await this.db.query(
      "SELECT data FROM platform_records WHERE tenant_id=$1 AND kind=$2 AND id=$3",
      [this.tenantId, kind, id],
    );
    return r.rows[0]?.data;
  }
  async list<T>(kind: string): Promise<T[]> {
    return (
      await this.db.query("SELECT data FROM platform_records WHERE tenant_id=$1 AND kind=$2 ORDER BY id", [
        this.tenantId,
        kind,
      ])
    ).rows.map((r) => r.data);
  }
  async put<T>(kind: string, id: string, data: T, createOnly = false) {
    try {
      await this.db.query(
        `INSERT INTO platform_records (tenant_id,kind,id,data) VALUES ($1,$2,$3,$4) ${createOnly ? "" : "ON CONFLICT (tenant_id,kind,id) DO UPDATE SET data=excluded.data"}`,
        [this.tenantId, kind, id, JSON.stringify(data)],
      );
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new Problem(409, "already_exists");
      throw e;
    }
    if (kind === "installation") {
      if ((data as { disconnected?: boolean }).disconnected) {
        await this.db.query("DELETE FROM platform_installations WHERE tenant_id=$1 AND installation_id=$2", [
          this.tenantId,
          id,
        ]);
        return;
      }
      const principal = (data as { principalArn?: string }).principalArn;
      if (principal)
        await this.db.query(
          "INSERT INTO platform_installations VALUES ($1,$2,$3) ON CONFLICT (principal_arn) DO UPDATE SET installation_id=excluded.installation_id WHERE platform_installations.tenant_id=excluded.tenant_id",
          [principal, this.tenantId, id],
        );
    }
    if (kind === "subscription") {
      await this.db.query(
        "INSERT INTO platform_customers (customer_id,tenant_id) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET customer_id=excluded.customer_id",
        [(data as { customerId: string }).customerId, this.tenantId],
      );
    }
    if (kind === "member") {
      await this.db.query(
        "INSERT INTO platform_memberships VALUES ($1,$2,$3) ON CONFLICT (tenant_id,user_id) DO UPDATE SET role=excluded.role",
        [this.tenantId, id, (data as { role: Role }).role],
      );
    }
  }
  async remove(kind: string, id: string) {
    await this.db.query("DELETE FROM platform_records WHERE tenant_id=$1 AND kind=$2 AND id=$3", [
      this.tenantId,
      kind,
      id,
    ]);
    if (kind === "member")
      await this.db.query("DELETE FROM platform_memberships WHERE tenant_id=$1 AND user_id=$2", [
        this.tenantId,
        id,
      ]);
  }
}
export class PgControlStore implements ControlStore {
  constructor(public pool: Pool) {}
  async system<T>(tenantId: string, fn: (docs: Documents) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [tenantId]);
      const result = await fn(new PgDocuments(db, tenantId));
      await db.query("COMMIT");
      return result;
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  async scope<T>(tenantId: string, userId: string, fn: (scope: TenantScope) => Promise<T>) {
    return this.system(tenantId, async (docs) => {
      const member = await docs.get<{ role: Role }>("member", userId);
      if (!member) throw new Problem(403, "not_a_member");
      return fn({
        role: member.role,
        docs,
        audit: async (action, resource) => {
          const id = randomUUID();
          await docs.put("audit", id, { id, userId, action, resource, at: Date.now() }, true);
        },
      });
    });
  }
  async createOrganization(userId: string, name: string) {
    const id = randomUUID();
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
      await db.query("INSERT INTO platform_directory VALUES ($1,$2)", [id, name]);
      await new PgDocuments(db, id).put("member", userId, { id: userId, role: "owner" });
      await db.query("COMMIT");
      return id;
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  async organizations(userId: string) {
    return (
      await this.pool.query(
        "SELECT d.tenant_id AS id,d.name,m.role FROM platform_directory d JOIN platform_memberships m USING(tenant_id) WHERE m.user_id=$1 ORDER BY d.name",
        [userId],
      )
    ).rows;
  }
  async installationByPrincipal(principal: string) {
    return (
      await this.pool.query(
        'SELECT tenant_id AS "tenantId",installation_id AS "installationId" FROM platform_installations WHERE principal_arn=$1',
        [principal],
      )
    ).rows[0];
  }
  async billingEvent(id: string, customerId: string, fn: (docs: Documents) => Promise<void>) {
    const tenant = (
      await this.pool.query("SELECT tenant_id FROM platform_customers WHERE customer_id=$1", [customerId])
    ).rows[0]?.tenant_id;
    if (!tenant) return;
    // Event marker and subscription update commit together; failures remain retryable.
    await this.system(tenant, async (docs) => {
      if (await docs.get("webhook", id)) return;
      await fn(docs);
      await docs.put("webhook", id, { id }, true);
    });
  }
}
