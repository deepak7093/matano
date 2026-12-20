import { test } from "node:test";
import assert from "node:assert/strict";
import { runProposal } from "../src/deployment.js";
import { Problem, type Documents } from "../src/domain.js";
function memory(): Documents {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(k: string, id: string) => values.get(k + id) as T | undefined,
    put: async (k, id, v, only) => {
      if (only && values.has(k + id)) throw new Problem(409, "exists");
      values.set(k + id, v);
    },
    list: async () => [],
    remove: async (k, id) => {
      values.delete(k + id);
    },
  };
}
test("runner cannot execute without approval or entitlement", async () => {
  const docs = memory();
  let executes = 0;
  const engine = {
    prepare: async () => ({ changeSet: "cs", changes: [] }),
    execute: async () => {
      executes++;
    },
  };
  await docs.put("proposal", "job", {
    id: "job",
    status: "ready",
    release: "v1",
    revision: "r1",
    changeSet: "cs",
    expiresAt: Date.now() + 10000,
  });
  await assert.rejects(runProposal(docs, "job", engine, true), /approval_required/);
  await assert.rejects(runProposal(docs, "job", engine, false), /subscription_required/);
  assert.equal(executes, 0);
});
test("runner executes exact approval once and releases lock", async () => {
  const docs = memory();
  let executes = 0;
  const p = {
    id: "job",
    status: "ready",
    release: "v1",
    revision: "r1",
    changeSet: "cs",
    expiresAt: Date.now() + 10000,
  };
  await docs.put("proposal", "job", p);
  await docs.put("approval", "job", { ...p, approvedBy: "owner" });
  const engine = {
    prepare: async () => ({ changeSet: "cs", changes: [] }),
    execute: async () => {
      executes++;
    },
  };
  await runProposal(docs, "job", engine, true);
  await runProposal(docs, "job", engine, true);
  assert.equal(executes, 1);
  assert.equal(await docs.get("lock", "deployment"), undefined);
});
test("parallel runners cannot overlap deployment", async () => {
  const docs = memory();
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  await docs.put("proposal", "job", { id: "job", status: "preparing" });
  const engine = {
    prepare: async () => {
      await wait;
      return { changeSet: "cs", changes: [] };
    },
    execute: async () => {},
  };
  const first = runProposal(docs, "job", engine, true);
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(runProposal(docs, "job", engine, true), /exists/);
  release();
  await first;
});
test("execution timeout retains deployment lock and blocks subsequent jobs", async () => {
  const docs = memory();
  const p = {
    id: "job",
    status: "ready",
    release: "v1",
    revision: "r1",
    changeSet: "cs",
    expiresAt: Date.now() + 10000,
  };
  await docs.put("proposal", "job", p);
  await docs.put("approval", "job", { ...p, approvedBy: "owner" });
  const engine = {
    prepare: async () => ({ changeSet: "cs", changes: [] }),
    execute: async () => {
      throw Error("network timeout");
    },
  };
  await assert.rejects(runProposal(docs, "job", engine, true), /network timeout/);
  assert.ok(await docs.get("lock", "deployment"));
  assert.equal((await docs.get<{ status: string }>("proposal", "job"))?.status, "blocked");
  await assert.rejects(runProposal(docs, "job", engine, true), /exists/);
});
