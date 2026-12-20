import { test } from "node:test";
import assert from "node:assert/strict";
import { readChangeSet, assertNonDestructive } from "../src/changesets.js";
import { validateTenantEndpoint } from "../src/aws.js";
test("registered API endpoint retains stage for direct browser requests", () => {
  const base = validateTenantEndpoint("https://abc.execute-api.us-east-1.amazonaws.com/prod/", "us-east-1");
  assert.equal(
    new URL("v1/queries", base).href,
    "https://abc.execute-api.us-east-1.amazonaws.com/prod/v1/queries",
  );
});
test("all change-set pages are displayed and inspected for destruction", async () => {
  const seen: (string | undefined)[] = [];
  const description = await readChangeSet(async (token) => {
    seen.push(token);
    return token
      ? {
          $metadata: {},
          ChangeSetId: "cs1",
          Changes: [{ ResourceChange: { Action: "Remove", LogicalResourceId: "Lake" } }],
        }
      : {
          $metadata: {},
          ChangeSetId: "cs1",
          NextToken: "page2",
          Changes: [{ ResourceChange: { Action: "Modify", LogicalResourceId: "Function" } }],
        };
  });
  assert.deepEqual(seen, [undefined, "page2"]);
  assert.equal(description.Changes?.length, 2);
  assert.throws(() => assertNonDestructive(description.Changes ?? []), /DESTRUCTIVE_CHANGE/);
});
