import Fastify from "fastify";
import cors from "@fastify/cors";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import { bearer, type Auth } from "./auth.js";
import {
  Problem,
  permissions,
  billingAccess,
  nextOnboardingState,
  safeReport,
  roles,
  type Action,
  type ControlStore,
  type Installation,
  type Subscription,
  type TenantScope,
} from "./domain.js";

export interface ControlDependencies {
  store: ControlStore;
  auth: Auth;
  origin: string;
  verifyInstallation(
    installation: Installation,
    roleArn: string,
    stackArn: string,
  ): Promise<{ endpoint: string; principalArn: string }>;
  billing: {
    customer(tenantId: string): Promise<string>;
    checkout(customer: string): Promise<string>;
    portal(customer: string): Promise<string>;
    event(body: string, signature: string): Promise<{ id: string; customerId: string } | undefined>;
    current(customerId: string): Promise<Subscription>;
  };
  jwks(): Promise<unknown>;
  workloadPrincipal?: (request: unknown) => string | undefined;
  releases: { version: string; manifestUrl: string }[];
}
const uuid = z.uuid();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function controlApp(deps: ControlDependencies) {
  const app = Fastify({ logger: false, bodyLimit: 65536 });
  app.register(cors, { origin: deps.origin });
  // Preserve the exact Stripe payload for signature verification.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_r, body, done) => done(null, body));
  app.addHook("preValidation", async (req) => {
    if (req.url !== "/v1/billing/webhook" && typeof req.body === "string") {
      try {
        req.body = JSON.parse(req.body);
      } catch {
        throw new Problem(400, "invalid_json");
      }
    }
  });
  app.setErrorHandler((e, _req, reply) => {
    const status =
      e instanceof Problem
        ? e.status
        : e instanceof z.ZodError
          ? 400
          : (e as { code?: string }).code?.startsWith("ERR_J")
            ? 401
            : 500;
    reply
      .code(status)
      .send({
        error:
          e instanceof Problem
            ? e.code
            : status === 400
              ? "invalid_request"
              : status === 401
                ? "invalid_token"
                : "internal_error",
      });
  });
  const scoped = async <T>(
    req: { headers: { authorization?: string }; params: unknown },
    action: Action | undefined,
    fn: (scope: TenantScope, userId: string, tenantId: string) => Promise<T>,
  ) => {
    const identity = await deps.auth.identity(bearer(req.headers.authorization));
    const tenantId = uuid.parse((req.params as { tenantId: string }).tenantId);
    return deps.store.scope(tenantId, identity.sub, async (scope) => {
      if (action && !permissions(scope.role).includes(action)) throw new Problem(403, "permission_denied");
      return fn(scope, identity.sub, tenantId);
    });
  };
  const managed = async (scope: TenantScope) => {
    const subscription = await scope.docs.get<Subscription>("subscription", "current");
    if (!subscription || !billingAccess(subscription.status, subscription.overdueSince, Date.now()).manage)
      throw new Problem(402, "subscription_required");
  };
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/.well-known/jwks.json", async () => deps.jwks());
  app.get("/v1/organizations", async (req) =>
    deps.store.organizations((await deps.auth.identity(bearer(req.headers.authorization))).sub),
  );
  app.post("/v1/organizations", async (req) => {
    const user = await deps.auth.identity(bearer(req.headers.authorization));
    const { name } = z
      .object({ name: z.string().trim().min(1).max(120) })
      .strict()
      .parse(req.body);
    return { id: await deps.store.createOrganization(user.sub, name) };
  });
  app.get("/v1/organizations/:tenantId/members", async (req) =>
    scoped(req, "members:write", (s) => s.docs.list("member")),
  );
  app.put("/v1/organizations/:tenantId/members/:userId", async (req) =>
    scoped(req, "members:write", async (s) => {
      const userId = z
        .string()
        .min(1)
        .max(200)
        .parse((req.params as { userId: string }).userId);
      const { role } = z
        .object({ role: z.enum(roles) })
        .strict()
        .parse(req.body);
      if (!(await s.docs.get("member", userId))) throw new Problem(404, "member_not_found");
      const owners = (await s.docs.list<{ id: string; role: string }>("member")).filter(
        (m) => m.role === "owner",
      );
      if (role !== "owner" && owners.length === 1 && owners[0].id === userId)
        throw new Problem(409, "last_owner");
      await s.docs.put("member", userId, { id: userId, role });
      await s.audit("member.role_changed", userId);
      return { status: "updated" };
    }),
  );
  app.delete("/v1/organizations/:tenantId/members/:userId", async (req) =>
    scoped(req, "members:write", async (s) => {
      const userId = z
        .string()
        .min(1)
        .max(200)
        .parse((req.params as { userId: string }).userId);
      const owners = (await s.docs.list<{ id: string; role: string }>("member")).filter(
        (m) => m.role === "owner",
      );
      if (owners.length === 1 && owners[0].id === userId) throw new Problem(409, "last_owner");
      await s.docs.remove("member", userId);
      await s.audit("member.removed", userId);
      return { status: "removed" };
    }),
  );
  app.post("/v1/organizations/:tenantId/invitations", async (req) =>
    scoped(req, "members:write", async (s) => {
      const value = z
        .object({ email: z.email(), role: z.enum(roles) })
        .strict()
        .parse(req.body);
      const token = randomBytes(32).toString("hex");
      const id = hash(token);
      await s.docs.put(
        "invitation",
        id,
        { ...value, email: value.email.toLowerCase(), expiresAt: Date.now() + 86400000 },
        true,
      );
      await s.audit("invitation.created", id);
      return { token, expiresIn: 86400 }; // Owner shares this link; no outbound email is sent.
    }),
  );
  app.post("/v1/organizations/:tenantId/accept-invitation", async (req) => {
    const user = await deps.auth.identity(bearer(req.headers.authorization));
    const tenantId = uuid.parse((req.params as { tenantId: string }).tenantId);
    const { token } = z
      .object({ token: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(req.body);
    return deps.store.system(tenantId, async (docs) => {
      const id = hash(token);
      const invitation = await docs.get<{ email: string; role: string; expiresAt: number }>("invitation", id);
      if (
        !invitation ||
        invitation.expiresAt < Date.now() ||
        !user.emailVerified ||
        user.email?.toLowerCase() !== invitation.email
      )
        throw new Problem(403, "invalid_invitation");
      if (!(await docs.get("member", user.sub)))
        await docs.put("member", user.sub, { id: user.sub, role: invitation.role }, true);
      await docs.remove("invitation", id);
      return { status: "accepted" };
    });
  });
  app.get("/v1/organizations/:tenantId/installations", async (req) =>
    scoped(req, undefined, (s) => s.docs.list<Installation>("installation")),
  );
  app.post("/v1/organizations/:tenantId/installations", async (req) =>
    scoped(req, "installation:write", async (s) => {
      await managed(s);
      const value = z
        .object({ account: z.string().regex(/^\d{12}$/), region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/) })
        .strict()
        .parse(req.body);
      const existing = await s.docs.list<Installation>("installation");
      if (existing.length) {
        if (existing[0].account !== value.account || existing[0].region !== value.region)
          throw new Problem(409, "installation_already_registered");
        return existing[0];
      }
      const installation: Installation = {
        ...value,
        id: randomUUID(),
        externalId: randomUUID(),
        challenge: randomBytes(32).toString("hex"),
        state: "pending",
      };
      await s.docs.put("installation", installation.id, installation, true);
      await s.audit("installation.created", installation.id);
      return installation;
    }),
  );
  app.post("/v1/organizations/:tenantId/installations/:installationId/verify", async (req) =>
    scoped(req, "installation:write", async (s) => {
      await managed(s);
      const id = uuid.parse((req.params as { installationId: string }).installationId);
      const input = z.object({ roleArn: z.string(), stackArn: z.string() }).strict().parse(req.body);
      const installation = await s.docs.get<Installation>("installation", id);
      if (!installation) throw new Problem(404, "installation_not_found");
      if (installation.state !== "pending") return installation;
      const verified = await deps.verifyInstallation(installation, input.roleArn, input.stackArn);
      const next = {
        ...installation,
        ...verified,
        roleArn: input.roleArn,
        state: nextOnboardingState(installation.state, "verified"),
      };
      await s.docs.put("installation", id, next);
      await s.audit("installation.verified", id);
      return next;
    }),
  );
  app.post("/v1/organizations/:tenantId/installations/:installationId/access-token", async (req) =>
    scoped(req, undefined, async (s, userId, tenantId) => {
      const id = uuid.parse((req.params as { installationId: string }).installationId);
      const installation = await s.docs.get<Installation>("installation", id);
      if (!installation || installation.state === "pending" || installation.disconnected)
        throw new Problem(409, "installation_not_verified");
      const subscription = await s.docs.get<Subscription>("subscription", "current");
      const manage =
        !!subscription && billingAccess(subscription.status, subscription.overdueSince, Date.now()).manage;
      const allowed = permissions(s.role).filter(
        (p) => manage || !["config:write", "deploy:approve", "installation:write"].includes(p),
      );
      return {
        token: await deps.auth.issue({ userId, tenantId, installationId: id, permissions: allowed }),
        expiresIn: 300,
        endpoint: installation.endpoint,
      };
    }),
  );
  app.post("/v1/organizations/:tenantId/installations/:installationId/disconnect", async (req) =>
    scoped(req, "installation:write", async (s) => {
      const id = uuid.parse((req.params as { installationId: string }).installationId);
      const installation = await s.docs.get<Installation>("installation", id);
      if (!installation) throw new Problem(404, "installation_not_found");
      await s.docs.put("installation", id, { ...installation, disconnected: true });
      await s.audit("installation.disconnected", id);
      return { status: "disconnected", dataRetained: true };
    }),
  );
  app.get("/v1/organizations/:tenantId/billing", async (req) =>
    scoped(req, "billing:write", (s) => s.docs.get("subscription", "current")),
  );
  for (const operation of ["checkout", "portal"] as const)
    app.post(`/v1/organizations/:tenantId/billing/${operation}`, async (req) =>
      scoped(req, "billing:write", async (s, _u, tenantId) => {
        let subscription = await s.docs.get<Subscription>("subscription", "current");
        if (!subscription) {
          subscription = {
            customerId: await deps.billing.customer(tenantId),
            status: "incomplete",
            overdueSince: null,
          };
          await s.docs.put("subscription", "current", subscription);
        }
        if (
          operation === "checkout" &&
          subscription.subscriptionId &&
          !["canceled", "incomplete_expired"].includes(subscription.status)
        )
          throw new Problem(409, "subscription_exists");
        const url = await deps.billing[operation](subscription.customerId);
        await s.audit(`billing.${operation}`, subscription.customerId);
        return { url };
      }),
    );
  app.post("/v1/billing/webhook", async (req) => {
    const event = await deps.billing.event(
      req.body as string,
      z.string().parse(req.headers["stripe-signature"]),
    );
    if (event)
      await deps.store.billingEvent(event.id, event.customerId, async (docs) => {
        const old = await docs.get<Subscription>("subscription", "current");
        const current = await deps.billing.current(event.customerId);
        await docs.put("subscription", "current", {
          ...current,
          overdueSince: current.status === "past_due" ? (old?.overdueSince ?? Date.now()) : null,
        });
      });
    return { received: true };
  });
  app.get("/v1/organizations/:tenantId/releases", async (req) =>
    scoped(req, undefined, async () => deps.releases),
  );
  app.get("/v1/organizations/:tenantId/audit", async (req) =>
    scoped(req, "members:write", (s) => s.docs.list("audit")),
  );
  app.post("/v1/installation/report", async (req) => {
    const principal = deps.workloadPrincipal?.(req);
    if (!principal) throw new Problem(401, "workload_authentication_required");
    const binding = await deps.store.installationByPrincipal(principal);
    if (!binding) throw new Problem(403, "unknown_installation");
    const report = safeReport(req.body);
    return deps.store.system(binding.tenantId, async (docs) => {
      const installation = await docs.get<Installation>("installation", binding.installationId);
      if (!installation) throw new Problem(404, "installation_not_found");
      const { usage, ...health } = report;
      await docs.put("installation", installation.id, {
        ...installation,
        ...health,
        state: nextOnboardingState(installation.state, report.state),
        lastSeen: Date.now(),
      });
      if (usage) {
        const usageId = `${installation.id}/${usage.hour}`;
        const previous = await docs.get<{ acceptedSourceBytes: number }>("usage", usageId);
        await docs.put("usage", usageId, {
          ...usage,
          acceptedSourceBytes: Math.max(usage.acceptedSourceBytes, previous?.acceptedSourceBytes ?? 0),
          installationId: installation.id,
          observational: true,
        });
      }
      const subscription = await docs.get<Subscription>("subscription", "current");
      return {
        accepted: true,
        manage:
          !!subscription && billingAccess(subscription.status, subscription.overdueSince, Date.now()).manage,
        releases: deps.releases,
      };
    });
  });
  app.get("/v1/organizations/:tenantId/usage", async (req) =>
    scoped(req, undefined, (s) => s.docs.list("usage")),
  );
  return app;
}
