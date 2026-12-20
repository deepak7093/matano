import { test } from "node:test";
import assert from "node:assert/strict";
import {
  permissions,
  assertApproval,
  billingAccess,
  nextOnboardingState,
  safeReport,
} from "../src/domain.js";

test("billing administrator cannot read security data or deploy", () => {
  assert.equal(permissions("billing").includes("data:read"), false);
  assert.equal(permissions("billing").includes("deploy:approve"), false);
  assert.ok(permissions("analyst").includes("query:write"));
  assert.equal(permissions("viewer").includes("query:write"), false);
});
test("approval binds release, configuration, change set and expiry", () => {
  const proposal = { release: "1", revision: "r1", changeSet: "cs1", expiresAt: 2000 };
  assert.doesNotThrow(() => assertApproval(proposal, { ...proposal }, 1000));
  for (const key of ["release", "revision", "changeSet"] as const) {
    assert.throws(() => assertApproval(proposal, { ...proposal, [key]: "other" }, 1000));
  }
  assert.throws(() => assertApproval(proposal, { ...proposal }, 2000));
});
test("payment restrictions preserve investigation and processing", () => {
  assert.equal(billingAccess("past_due", 0, 6 * 86400000).manage, true);
  assert.equal(billingAccess("past_due", 0, 7 * 86400000).manage, false);
  assert.deepEqual(billingAccess("canceled", null, 0), { manage: false, investigate: true, process: true });
});
test("onboarding rejects skipped states and supports retries", () => {
  assert.equal(nextOnboardingState("pending", "verified"), "verified");
  assert.equal(nextOnboardingState("verified", "verified"), "verified");
  assert.throws(() => nextOnboardingState("pending", "active"));
});
test("reports reject payloads and free-form diagnostics", () => {
  assert.throws(() => safeReport({ state: "active", logs: "secret event" }));
  assert.throws(() => safeReport({ state: "active", errorCode: "raw security payload" }));
  assert.deepEqual(safeReport({ state: "active", version: "1.2.3" }), { state: "active", version: "1.2.3" });
});
