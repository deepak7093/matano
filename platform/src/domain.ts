import { z } from "zod";

export class Problem extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}
export const roles = ["owner", "administrator", "analyst", "viewer", "billing"] as const;
export type Role = (typeof roles)[number];
export const actions = [
  "data:read",
  "query:write",
  "workflow:write",
  "config:write",
  "deploy:approve",
  "members:write",
  "billing:write",
  "installation:write",
] as const;
export type Action = (typeof actions)[number];
export function permissions(role: Role): Action[] {
  switch (role) {
    case "owner":
      return [...actions];
    case "administrator":
      return ["data:read", "query:write", "workflow:write", "config:write", "deploy:approve"];
    case "analyst":
      return ["data:read", "query:write", "workflow:write"];
    case "viewer":
      return ["data:read"];
    case "billing":
      return ["billing:write"];
  }
}
export const states = ["pending", "verified", "provisioning", "validating", "active"] as const;
export type State = (typeof states)[number];
export function nextOnboardingState(current: State, next: State): State {
  if (next !== current && states.indexOf(next) !== states.indexOf(current) + 1)
    throw new Problem(409, "invalid_onboarding_transition");
  return next;
}
export interface ApprovalBinding {
  release: string;
  revision: string;
  changeSet: string;
  expiresAt: number;
}
export function assertApproval(proposal: ApprovalBinding, approval: ApprovalBinding, now: number) {
  if (
    proposal.expiresAt <= now ||
    ["release", "revision", "changeSet", "expiresAt"].some(
      (k) => proposal[k as keyof ApprovalBinding] !== approval[k as keyof ApprovalBinding],
    )
  ) {
    throw new Problem(409, "stale_approval");
  }
}
export function billingAccess(status: string, overdueSince: number | null, now: number) {
  return {
    manage:
      ["active", "trialing"].includes(status) ||
      (status === "past_due" && overdueSince !== null && now - overdueSince < 7 * 86400000),
    investigate: true,
    process: true,
  };
}
export const reportSchema = z
  .object({
    state: z.enum(states),
    version: z
      .string()
      .regex(/^[a-zA-Z0-9._-]{1,80}$/)
      .optional(),
    jobId: z.uuid().optional(),
    errorCode: z.enum(["BUILD_FAILED", "DEPLOY_FAILED", "VALIDATION_FAILED", "TRUST_REVOKED"]).optional(),
    usage: z
      .object({
        hour: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/),
        acceptedSourceBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .optional(),
  })
  .strict();
export const safeReport = (value: unknown) => reportSchema.parse(value);
export interface Principal {
  userId: string;
  tenantId: string;
  installationId: string;
  permissions: Action[];
}
export interface Installation {
  id: string;
  account: string;
  region: string;
  roleArn?: string;
  externalId: string;
  challenge: string;
  state: State;
  endpoint?: string;
  principalArn?: string;
  version?: string;
  lastSeen?: number;
  disconnected?: boolean;
}
export interface Subscription {
  customerId: string;
  subscriptionId?: string;
  status: string;
  overdueSince: number | null;
}
export interface RecordValue {
  [key: string]: unknown;
}
export interface Documents {
  get<T>(kind: string, id: string): Promise<T | undefined>;
  list<T>(kind: string): Promise<T[]>;
  put<T>(kind: string, id: string, value: T, createOnly?: boolean): Promise<void>;
  remove(kind: string, id: string): Promise<void>;
  removeIf?(kind: string, id: string, field: string, value: string | number): Promise<void>;
}
export interface TenantScope {
  role: Role;
  docs: Documents;
  audit(action: string, resource: string): Promise<void>;
}
export interface ControlStore {
  createOrganization(userId: string, name: string): Promise<string>;
  organizations(userId: string): Promise<{ id: string; name: string; role: Role }[]>;
  scope<T>(tenantId: string, userId: string, fn: (scope: TenantScope) => Promise<T>): Promise<T>;
  installationByPrincipal(
    principalArn: string,
  ): Promise<{ tenantId: string; installationId: string } | undefined>;
  system<T>(tenantId: string, fn: (docs: Documents) => Promise<T>): Promise<T>;
  billingEvent(id: string, customerId: string, fn: (docs: Documents) => Promise<void>): Promise<void>;
}
