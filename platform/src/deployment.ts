import { randomUUID } from "node:crypto";
import { Problem, assertApproval, type ApprovalBinding, type Documents } from "./domain.js";
import type { Proposal } from "./tenant.js";
export interface DeploymentEngine {
  prepare(proposal: Proposal): Promise<{ changeSet: string; changes: unknown }>;
  execute(proposal: Proposal): Promise<void>;
}
export class DeploymentTerminalFailure extends Error {}
export async function runProposal(docs: Documents, id: string, engine: DeploymentEngine, manage: boolean) {
  if (!manage) throw new Problem(402, "subscription_required");
  const owner = randomUUID();
  // No expiry: a crashed runner requires explicit tenant-admin recovery after
  // checking CloudFormation/CodeBuild. Never let an expired lease overlap a deploy.
  await docs.put("lock", "deployment", { owner, jobId: id, createdAt: Date.now() }, true);
  let releaseLock = true;
  try {
    const p = await docs.get<Proposal>("proposal", id);
    if (!p) throw new Problem(404, "proposal_not_found");
    if (p.status === "succeeded") return;
    if (p.status === "preparing") {
      const result = await engine.prepare(p);
      await docs.put("proposal", id, { ...p, ...result, status: "ready" });
      return;
    }
    const approval = await docs.get<ApprovalBinding & { approvedBy: string }>("approval", id);
    if (p.status !== "ready" || !approval) throw new Problem(409, "approval_required");
    assertApproval(p, approval, Date.now());
    await docs.put("proposal", id, { ...p, status: "running" });
    releaseLock = false;
    try {
      await engine.execute(p);
      await docs.put("proposal", id, { ...p, status: "succeeded" });
      releaseLock = true;
    } catch (e) {
      releaseLock = e instanceof DeploymentTerminalFailure;
      await docs.put("proposal", id, {
        ...p,
        status: releaseLock ? "failed" : "blocked",
        errorCode: releaseLock ? "DEPLOY_FAILED" : "DEPLOY_OUTCOME_UNKNOWN",
      });
      throw e;
    }
  } catch (e) {
    const p = await docs.get<Proposal>("proposal", id);
    if (p?.status === "preparing")
      await docs.put("proposal", id, { ...p, status: "failed", errorCode: "BUILD_FAILED" });
    throw e;
  } finally {
    if (releaseLock) {
      if (docs.removeIf) await docs.removeIf("lock", "deployment", "owner", owner);
      else await docs.remove("lock", "deployment");
    }
  }
}
