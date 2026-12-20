import Fastify from "fastify";
import cors from "@fastify/cors";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { bearer, type Auth } from "./auth.js";
import {
  Problem,
  assertApproval,
  type Action,
  type ApprovalBinding,
  type Documents,
  type Principal,
} from "./domain.js";

export interface QueryEngine {
  start(sql: string, token: string): Promise<string>;
  status(executionId: string): Promise<unknown>;
  results(executionId: string, nextToken?: string): Promise<unknown>;
  cancel(executionId: string): Promise<void>;
}
export interface TenantDependencies {
  docs: Documents;
  auth: Auth;
  tenantId: string;
  installationId: string;
  origin: string;
  query: QueryEngine;
  startJob(id: string): Promise<void>;
  putSecret?(name: string, value: string): Promise<void>;
  putRevision?(id: string, files: Record<string, string>): Promise<void>;
  validateInstallation?(): Promise<void>;
}
export interface Proposal extends ApprovalBinding {
  id: string;
  status: "preparing" | "ready" | "queued" | "running" | "succeeded" | "failed" | "blocked";
  approvedBy?: string;
  approvedAt?: number;
  createdBy: string;
  errorCode?: string;
  target?: "common" | "main";
}
export const revisionSchema = z
  .object({
    files: z.record(
      z
        .string()
        .regex(
          /^(matano\.config\.yml|(?:log_sources|detections|integrations)\/[a-zA-Z0-9_-]+\/(?:[a-zA-Z0-9_-]+\/)?[a-zA-Z0-9_.-]+\.(?:yml|yaml|py))$/,
        ),
      z.string().max(200000),
    ),
  })
  .strict();
export function validateSql(sql: string) {
  const clean = sql.trim().replace(/;$/, "");
  if (
    !/^(select|with)\b/i.test(clean) ||
    /;|--|\/\*|\b(insert|update|delete|drop|alter|create|unload|grant|revoke|execute|call)\b/i.test(clean)
  )
    throw new Problem(400, "read_only_sql_required");
  for (const match of clean.matchAll(/\b(?:from|join)\s+([a-zA-Z_][\w.]*)/gi)) {
    const parts = match[1].split(".");
    if (parts.length > 2 || (parts.length === 2 && parts[0].toLowerCase() !== "matano"))
      throw new Problem(400, "catalog_not_allowed");
  }
  return clean;
}
export function tenantApp(deps: TenantDependencies) {
  const app = Fastify({ logger: false, bodyLimit: 1048576 });
  app.register(cors, { origin: deps.origin });
  app.setErrorHandler((error, _req, reply) => {
    const status =
      error instanceof Problem
        ? error.status
        : error instanceof z.ZodError
          ? 400
          : (error as { code?: string }).code?.startsWith("ERR_J")
            ? 401
            : 500;
    reply
      .code(status)
      .send({
        error:
          error instanceof Problem
            ? error.code
            : status === 400
              ? "invalid_request"
              : status === 401
                ? "invalid_token"
                : "internal_error",
      });
  });
  const authorize = async (
    req: { headers: { authorization?: string } },
    action: Action,
  ): Promise<Principal> => {
    const p = await deps.auth.tenant(bearer(req.headers.authorization));
    if (
      p.tenantId !== deps.tenantId ||
      p.installationId !== deps.installationId ||
      !p.permissions.includes(action)
    )
      throw new Problem(403, "permission_denied");
    if (await deps.docs.get("denied_user", p.userId)) throw new Problem(403, "user_denied");
    return p;
  };
  const audit = async (p: Principal, action: string, resource: string) => {
    const id = randomUUID();
    await deps.docs.put("audit", id, { id, userId: p.userId, action, resource, at: Date.now() }, true);
  };
  const ownedQuery = async (id: string, p: Principal) => {
    const q = await deps.docs.get<{ id: string; userId: string; executionId: string }>("query", id);
    if (!q || q.userId !== p.userId) throw new Problem(404, "query_not_found");
    return q;
  };
  app.get("/health", async () => ({ status: "ok" }));
  app.post("/v1/queries", async (req, reply) => {
    const p = await authorize(req, "query:write");
    const { sql } = z
      .object({ sql: z.string().min(1).max(100000) })
      .strict()
      .parse(req.body);
    const clean = validateSql(sql);
    const key = z.string().min(1).max(128).parse(req.headers["idempotency-key"]);
    const id = createHash("sha256").update(`${p.userId}/${key}`).digest("hex");
    const old = await deps.docs.get<{ sql: string }>("query", id);
    if (old && old.sql !== clean) throw new Problem(409, "idempotency_conflict");
    if (!old) {
      // Athena's own request token makes retries safe even if local persistence fails.
      const executionId = await deps.query.start(clean, id);
      await deps.docs.put("query", id, {
        id,
        userId: p.userId,
        sql: clean,
        executionId,
        createdAt: Date.now(),
      });
      await audit(p, "query.submitted", id);
    }
    return reply.code(202).send({ id });
  });
  app.get("/v1/queries/:id", async (req) => {
    const p = await authorize(req, "data:read");
    const q = await ownedQuery((req.params as { id: string }).id, p);
    return deps.query.status(q.executionId);
  });
  app.get("/v1/queries/:id/results", async (req) => {
    const p = await authorize(req, "data:read");
    const q = await ownedQuery((req.params as { id: string }).id, p);
    const { nextToken } = z.object({ nextToken: z.string().max(10000).optional() }).parse(req.query);
    return deps.query.results(q.executionId, nextToken);
  });
  app.post("/v1/queries/:id/cancel", async (req) => {
    const p = await authorize(req, "query:write");
    const q = await ownedQuery((req.params as { id: string }).id, p);
    await deps.query.cancel(q.executionId);
    return { status: "canceled" };
  });
  app.get("/v1/alerts", async (req) => {
    await authorize(req, "data:read");
    return {
      table: "matano_alerts",
      sql: "SELECT * FROM matano_alerts WHERE ts > current_timestamp - interval '1' day LIMIT 100",
    };
  });
  for (const kind of ["investigation", "saved_search"] as const) {
    app.get(`/v1/${kind}`, async (req) => {
      await authorize(req, "data:read");
      return deps.docs.list(kind);
    });
    app.post(`/v1/${kind}`, async (req) => {
      const p = await authorize(req, "workflow:write");
      const value = z
        .object({
          id: z.uuid().optional(),
          title: z.string().min(1).max(200),
          content: z.string().max(100000),
          status: z.enum(["open", "investigating", "closed"]).optional(),
          assignee: z.string().max(200).optional(),
        })
        .strict()
        .parse(req.body);
      const id = value.id ?? randomUUID();
      await deps.docs.put(kind, id, { ...value, id, updatedBy: p.userId, updatedAt: Date.now() });
      await audit(p, `${kind}.updated`, id);
      return { id };
    });
  }
  app.get("/v1/revisions", async (req) => {
    await authorize(req, "config:write");
    return deps.docs.list("revision");
  });
  app.post("/v1/revisions", async (req) => {
    const p = await authorize(req, "config:write");
    const value = revisionSchema.parse(req.body);
    const id = randomUUID();
    if (!Object.keys(value.files).length) throw new Problem(400, "empty_revision");
    if (Buffer.byteLength(JSON.stringify(value)) > 300000) throw new Problem(413, "revision_too_large");
    if (deps.putRevision) await deps.putRevision(id, value.files);
    await deps.docs.put(
      "revision",
      id,
      { id, files: value.files, createdBy: p.userId, createdAt: Date.now() },
      true,
    );
    await audit(p, "revision.created", id);
    return { id };
  });
  app.put("/v1/secrets/:name", async (req) => {
    const p = await authorize(req, "config:write");
    const name = z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,80}$/)
      .parse((req.params as { name: string }).name);
    const { value } = z
      .object({ value: z.string().min(1).max(60000) })
      .strict()
      .parse(req.body);
    if (!deps.putSecret) throw new Problem(503, "secret_store_unavailable");
    await deps.putSecret(name, value);
    await audit(p, "secret.updated", name);
    return { status: "updated" };
  });
  app.get("/v1/proposals", async (req) => {
    await authorize(req, "config:write");
    return deps.docs.list("proposal");
  });
  app.post("/v1/proposals", async (req, reply) => {
    const p = await authorize(req, "config:write");
    const value = z
      .object({
        revision: z.uuid(),
        release: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/),
        target: z.enum(["common", "main"]).default("main"),
      })
      .strict()
      .parse(req.body);
    if (!(await deps.docs.get("revision", value.revision))) throw new Problem(404, "revision_not_found");
    const key = z.string().min(1).max(128).parse(req.headers["idempotency-key"]);
    const id = createHash("sha256").update(`${p.userId}/${key}`).digest("hex");
    const old = await deps.docs.get<Proposal>("proposal", id);
    if (
      old &&
      (old.revision !== value.revision || old.release !== value.release || old.target !== value.target)
    )
      throw new Problem(409, "idempotency_conflict");
    if (!old)
      await deps.docs.put(
        "proposal",
        id,
        {
          ...value,
          id,
          changeSet: "",
          expiresAt: Date.now() + 86400000,
          status: "preparing",
          createdBy: p.userId,
        },
        true,
      );
    await deps.startJob(id);
    await audit(p, "proposal.created", id);
    return reply.code(202).send({ id });
  });
  app.post("/v1/proposals/:id/approve", async (req, reply) => {
    const p = await authorize(req, "deploy:approve");
    const id = (req.params as { id: string }).id;
    const approval = z
      .object({ release: z.string(), revision: z.string(), changeSet: z.string(), expiresAt: z.number() })
      .strict()
      .parse(req.body);
    const proposal = await deps.docs.get<Proposal>("proposal", id);
    if (!proposal || proposal.status !== "ready") throw new Problem(409, "proposal_not_ready");
    assertApproval(proposal, approval, Date.now());
    const existing = await deps.docs.get<ApprovalBinding>("approval", id);
    if (existing) assertApproval(existing, approval, Date.now());
    else
      await deps.docs.put(
        "approval",
        id,
        { ...approval, approvedBy: p.userId, approvedAt: Date.now() },
        true,
      );
    // Runner checks this immutable approval again before executing a change set.
    await deps.startJob(id);
    await audit(p, "proposal.approved", id);
    return reply.code(202).send({ id });
  });
  app.get("/v1/audit", async (req) => {
    await authorize(req, "deploy:approve");
    return deps.docs.list("audit");
  });
  app.post("/v1/installation/validate", async (req) => {
    const p = await authorize(req, "deploy:approve");
    const state = await deps.docs.get<{ state: string }>("installation", "status");
    if (state?.state !== "validating" && state?.state !== "active")
      throw new Problem(409, "deployment_validation_not_ready");
    if (!deps.validateInstallation) throw new Problem(503, "validation_unavailable");
    await deps.validateInstallation();
    await deps.docs.put("installation", "status", { state: "active" });
    await audit(p, "installation.validated", deps.installationId);
    return { state: "active" };
  });
  return app;
}
