import { test } from "node:test";
import assert from "node:assert/strict";
import { controlApp, type ControlDependencies } from "../src/control.js";
import { Problem, type Documents, type ControlStore, type Role } from "../src/domain.js";
const tenant = "00000000-0000-4000-8000-000000000001";
function fixture(role: Role = "owner") {
  const values = new Map<string, unknown>();
  let issued: unknown;
  const docs: Documents = {
    get: async <T>(k: string, id: string) => values.get(k + id) as T | undefined,
    list: async <T>(k: string) => [...values].filter(([key]) => key.startsWith(k)).map(([, v]) => v as T),
    put: async (k, id, v) => {
      values.set(k + id, v);
    },
    remove: async (k, id) => {
      values.delete(k + id);
    },
  };
  const store: ControlStore = {
    createOrganization: async () => tenant,
    organizations: async () => [],
    scope: async (id, _user, fn) => {
      if (id !== tenant) throw new Problem(403, "not_a_member");
      return fn({ role, docs, audit: async () => {} });
    },
    system: async (_id, fn) => fn(docs),
    installationByPrincipal: async () => undefined,
    billingEvent: async (_id, _customer, fn) => fn(docs),
  };
  const deps: ControlDependencies = {
    store,
    origin: "https://portal.example",
    auth: {
      identity: async () => ({ sub: "user", email: "user@example.com", emailVerified: true }),
      tenant: async () => {
        throw Error();
      },
      issue: async (p) => {
        issued = p;
        return "token";
      },
    },
    verifyInstallation: async () => ({ endpoint: "https://tenant.example", principalArn: "role" }),
    billing: {
      customer: async () => "cus_1",
      checkout: async () => "https://billing.example",
      portal: async () => "https://billing.example",
      event: async () => undefined,
      current: async () => ({ customerId: "cus", status: "active", overdueSince: null }),
    },
    jwks: async () => ({ keys: [] }),
    releases: [],
  };
  return { app: controlApp(deps), docs, issued: () => issued };
}
test("control rejects cross-tenant identifiers", async () => {
  const { app } = fixture();
  const r = await app.inject({
    url: "/v1/organizations/00000000-0000-4000-8000-000000000002/installations",
    headers: { authorization: "Bearer x" },
  });
  assert.equal(r.statusCode, 403);
  await app.close();
});
test("last owner cannot be demoted", async () => {
  const { app, docs } = fixture();
  await docs.put("member", "user", { id: "user", role: "owner" });
  const r = await app.inject({
    method: "PUT",
    url: `/v1/organizations/${tenant}/members/user`,
    headers: { authorization: "Bearer x" },
    payload: { role: "viewer" },
  });
  assert.equal(r.statusCode, 409);
  await app.close();
});
test("subscription cancellation removes deployment permissions but preserves investigations", async () => {
  const { app, docs, issued } = fixture();
  const id = "00000000-0000-4000-8000-000000000003";
  await docs.put("installation", id, { id, state: "active", endpoint: "https://tenant.example" });
  await docs.put("subscription", "current", { customerId: "cus", status: "canceled", overdueSince: null });
  const r = await app.inject({
    method: "POST",
    url: `/v1/organizations/${tenant}/installations/${id}/access-token`,
    headers: { authorization: "Bearer x" },
  });
  assert.equal(r.statusCode, 200);
  const p = issued() as { permissions: string[] };
  assert.ok(p.permissions.includes("data:read"));
  assert.equal(p.permissions.includes("deploy:approve"), false);
  await app.close();
});
test("workload requests cannot spoof an IAM principal using a header", async () => {
  const { app } = fixture();
  const r = await app.inject({
    method: "POST",
    url: "/v1/installation/report",
    headers: { "x-principal-arn": "role" },
    payload: { state: "active" },
  });
  assert.equal(r.statusCode, 401);
  await app.close();
});
