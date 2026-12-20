import type { Change, DescribeChangeSetCommandOutput } from "@aws-sdk/client-cloudformation";
export async function readChangeSet(
  fetchPage: (nextToken?: string) => Promise<DescribeChangeSetCommandOutput>,
) {
  const first = await fetchPage();
  const changes = [...(first.Changes ?? [])];
  let token = first.NextToken;
  const seen = new Set<string>();
  while (token) {
    if (seen.has(token)) throw new Error("CHANGESET_PAGINATION_LOOP");
    seen.add(token);
    const page = await fetchPage(token);
    if (page.ChangeSetId !== first.ChangeSetId) throw new Error("CHANGESET_PAGE_MISMATCH");
    changes.push(...(page.Changes ?? []));
    token = page.NextToken;
  }
  return { ...first, Changes: changes, NextToken: undefined };
}
export function assertNonDestructive(changes: Change[]) {
  if (
    changes.some(
      (c) =>
        c.ResourceChange?.Action === "Remove" ||
        ["True", "Conditional"].includes(c.ResourceChange?.Replacement ?? ""),
    )
  )
    throw new Error("DESTRUCTIVE_CHANGE_REQUIRES_MANUAL_DEPLOY");
}
