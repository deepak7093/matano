import { test } from "node:test";
import assert from "node:assert/strict";
import { tenantApp, type TenantDependencies } from "../src/tenant.js";
import type { Documents } from "../src/domain.js";
class Memory implements Documents {
  values = new Map<string, unknown>();
  async get<T>(k: string, id: string) {
    return this.values.get(`${k}/${id}`) as T | undefined;
  }
  async list<T>(k: string) {
    return [...this.values].filter(([key]) => key.startsWith(k + "/")).map(([, v]) => v as T);
  }
  async put<T>(k: string, id: string, v: T, only = false) {
    if (only && this.values.has(`${k}/${id}`)) throw new Error("exists");
    this.values.set(`${k}/${id}`, v);
  }
  async remove(k: string, id: string) {
    this.values.delete(`${k}/${id}`);
  }
}
function fixture(permission: string[] = ["data:read", "query:write"]) {
  const docs = new Memory();
  let submitted = 0;
  const deps = {
    docs,
    installationId: "install-1",
    tenantId: "tenant-1",
    origin: "https://portal.example",
    auth: {
      tenant: async () => ({
        userId: "user-1",
        tenantId: "tenant-1",
        installationId: "install-1",
        permissions: permission,
      }),
    },
    query: {
      start: async () => {
        submitted++;
        return "athena-1";
      },
      status: async () => ({ state: "SUCCEEDED" }),
      results: async () => ({ rows: [] }),
      cancel: async () => {},
    },
    startJob: async () => {},
  } as unknown as TenantDependencies;
  return { app: tenantApp(deps), docs, submitted: () => submitted, deps };
}
test("unauthorized SQL never reaches Athena", async () => {
  const { app, submitted } = fixture(["data:read"]);
  const r = await app.inject({
    method: "POST",
    url: "/v1/queries",
    headers: { authorization: "Bearer token", "idempotency-key": "q1" },
    payload: { sql: "SELECT * FROM matano_alerts" },
  });
  assert.equal(r.statusCode, 403);
  assert.equal(submitted(), 0);
  await app.close();
});
test("queries are idempotent and owned by their submitter", async () => {
  const { app, docs, submitted } = fixture();
  const request = {
    method: "POST" as const,
    url: "/v1/queries",
    headers: { authorization: "Bearer token", "idempotency-key": "q1" },
    payload: { sql: "SELECT * FROM matano_alerts" },
  };
  const first = await app.inject(request);
  const second = await app.inject(request);
  assert.equal(first.statusCode, 202);
  assert.equal(first.json().id, second.json().id);
  assert.equal(submitted(), 1);
  await docs.put("query", "other", { id: "other", userId: "user-2", executionId: "x" });
  assert.equal(
    (await app.inject({ url: "/v1/queries/other/results", headers: { authorization: "Bearer token" } }))
      .statusCode,
    404,
  );
  await app.close();
});
test("wrong tenant tokens are rejected even with valid permissions", async () => {
  const { deps } = fixture();
  deps.tenantId = "another-tenant";
  const app = tenantApp(deps);
  assert.equal(
    (await app.inject({ url: "/v1/alerts", headers: { authorization: "Bearer token" } })).statusCode,
    403,
  );
  await app.close();
});
test("write and multi-statement SQL is rejected", async () => {
  const { app, submitted } = fixture();
  for (const sql of [
    "DROP TABLE alerts",
    "SELECT 1; DROP TABLE alerts",
    "SELECT * FROM other_catalog.secret.table",
  ]) {
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/queries",
          headers: { authorization: "Bearer token", "idempotency-key": "key" },
          payload: { sql },
        })
      ).statusCode,
      400,
    );
  }
  assert.equal(submitted(), 0);
  await app.close();
});
test("stale approval never starts a build", async () => {
  const { deps, docs } = fixture(["deploy:approve"]);
  let builds = 0;
  deps.startJob = async () => {
    builds++;
  };
  await docs.put("proposal", "p1", {
    id: "p1",
    status: "ready",
    release: "v1",
    revision: "r1",
    changeSet: "cs1",
    expiresAt: Date.now() + 10000,
  });
  const app = tenantApp(deps);
  const r = await app.inject({
    method: "POST",
    url: "/v1/proposals/p1/approve",
    headers: { authorization: "Bearer token" },
    payload: { release: "v2", revision: "r1", changeSet: "cs1", expiresAt: Date.now() + 10000 },
  });
  assert.equal(r.statusCode, 409);
  assert.equal(builds, 0);
  await app.close();
});
test("identical approval retries a failed build submission", async () => {
  const { deps, docs } = fixture(["deploy:approve"]);
  let attempts = 0;
  deps.startJob = async () => {
    if (++attempts === 1) throw Error("temporarily unavailable");
  };
  const binding = { release: "v1", revision: "r1", changeSet: "cs1", expiresAt: Date.now() + 10000 };
  await docs.put("proposal", "p1", { id: "p1", status: "ready", ...binding });
  const app = tenantApp(deps);
  const request = {
    method: "POST" as const,
    url: "/v1/proposals/p1/approve",
    headers: { authorization: "Bearer token" },
    payload: binding,
  };
  assert.equal((await app.inject(request)).statusCode, 500);
  assert.equal((await app.inject(request)).statusCode, 202);
  assert.equal(attempts, 2);
  assert.equal(
    (await app.inject({ ...request, payload: { ...binding, changeSet: "different" } })).statusCode,
    409,
  );
  await app.close();
});
