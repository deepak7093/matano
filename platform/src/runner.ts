import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import {
  CloudFormationClient,
  DescribeStacksCommand,
  DescribeChangeSetCommand,
  ExecuteChangeSetCommand,
  waitUntilChangeSetCreateComplete,
  waitUntilStackCreateComplete,
  waitUntilStackUpdateComplete,
} from "@aws-sdk/client-cloudformation";
import { parse } from "yaml";
import { DynamoDocuments } from "./aws.js";
import { required } from "./factory.js";
import { runProposal, DeploymentTerminalFailure, type DeploymentEngine } from "./deployment.js";
import { readChangeSet, assertNonDestructive } from "./changesets.js";
import { revisionSchema, type Proposal } from "./tenant.js";
import { reportInstallation } from "./installation.js";

function command(executable: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { env, stdio: "inherit", shell: false });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("BUILD_FAILED"))));
  });
}
export async function main() {
  const docs = new DynamoDocuments(required("STATE_TABLE"));
  const id = required("JOB_ID");
  const entitlement = await reportInstallation(); // Fail closed for management during control-plane outages.
  const cf = new CloudFormationClient({});
  const engine: DeploymentEngine = {
    async prepare(p: Proposal) {
      if (p.release !== required("RUNNER_RELEASE")) throw new Error("RELEASE_IMAGE_MISMATCH");
      const revision = await docs.get<{ files: Record<string, string> }>("revision", p.revision);
      if (!revision) throw new Error("REVISION_NOT_FOUND");
      const files = revisionSchema.parse({ files: revision.files }).files;
      const config = parse(files["matano.config.yml"] ?? "");
      if (
        config?.aws?.account !== required("TENANT_ACCOUNT") ||
        config?.aws?.region !== required("AWS_REGION") ||
        (config?.project_label ?? "") !== (process.env.PROJECT_LABEL ?? "")
      )
        throw new Error("CONFIG_ACCOUNT_MISMATCH");
      const directory = await mkdtemp(join(tmpdir(), "matano-revision-"));
      try {
        for (const [name, body] of Object.entries(files)) {
          const path = join(directory, name);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, body, { flag: "wx" });
        }
        // The approved image contains the existing Matano CLI/CDK and native assets.
        // --exclusively prevents unreviewed deployment of stack dependencies.
        const name = `matano-${p.id}`;
        const target = p.target ?? "main";
        await command(
          "node",
          [
            "/opt/platform/node_modules/aws-cdk/bin/cdk",
            "deploy",
            target === "common" ? "DPCommonStack" : "DPMainStack",
            "--exclusively",
            "--method=prepare-change-set",
            "--change-set-name",
            name,
            "--require-approval",
            "never",
            "--app",
            "node /opt/matano/infra/dist/bin/app.js",
            "--output",
            join(directory, "cdk.out"),
            "--context",
            `matanoUserDirectory=${directory}`,
            "--context",
            `matanoAwsAccountId=${required("TENANT_ACCOUNT")}`,
            "--context",
            `matanoAwsRegion=${required("AWS_REGION")}`,
          ],
          {
            ...process.env,
            MATANO_CDK_ACCOUNT: required("TENANT_ACCOUNT"),
            MATANO_CDK_REGION: required("AWS_REGION"),
            MATANO_PROJECT_LABEL: process.env.PROJECT_LABEL,
          },
        );
        const stackName = required(target === "common" ? "COMMON_STACK_NAME" : "MAIN_STACK_NAME");
        await waitUntilChangeSetCreateComplete(
          { client: cf, maxWaitTime: 300 },
          { StackName: stackName, ChangeSetName: name },
        );
        const changeSet = await readChangeSet((NextToken) =>
          cf.send(new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: name, NextToken })),
        );
        return { changeSet: changeSet.ChangeSetId!, changes: changeSet.Changes ?? [] };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    async execute(p) {
      const stackName = required(p.target === "common" ? "COMMON_STACK_NAME" : "MAIN_STACK_NAME");
      const change = await readChangeSet((NextToken) =>
        cf.send(
          new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: p.changeSet, NextToken }),
        ),
      );
      if (change.ChangeSetId !== p.changeSet || change.ExecutionStatus !== "AVAILABLE")
        throw new DeploymentTerminalFailure("CHANGESET_NOT_AVAILABLE");
      try {
        assertNonDestructive(change.Changes ?? []);
      } catch {
        throw new DeploymentTerminalFailure("DESTRUCTIVE_CHANGE_REQUIRES_MANUAL_DEPLOY");
      }
      const stack = await cf.send(new DescribeStacksCommand({ StackName: stackName }));
      const create = stack.Stacks?.[0].StackStatus === "REVIEW_IN_PROGRESS";
      await cf.send(
        new ExecuteChangeSetCommand({
          StackName: stackName,
          ChangeSetName: p.changeSet,
          ClientRequestToken: p.id,
        }),
      );
      const wait = create ? waitUntilStackCreateComplete : waitUntilStackUpdateComplete;
      try {
        await wait({ client: cf, maxWaitTime: 3600 }, { StackName: stackName });
      } catch (error) {
        const state = await cf.send(new DescribeStacksCommand({ StackName: stackName }));
        const status = state.Stacks?.[0].StackStatus ?? "";
        if (status === (create ? "CREATE_COMPLETE" : "UPDATE_COMPLETE")) return;
        if (status.endsWith("_COMPLETE") || status.endsWith("_FAILED"))
          throw new DeploymentTerminalFailure("DEPLOY_FAILED");
        throw error;
      }
    },
  };
  await runProposal(docs, id, engine, entitlement.manage);
  const proposal = await docs.get<Proposal>("proposal", id);
  if (proposal?.status === "succeeded") {
    const previous = await docs.get<{ state: string }>("installation", "status");
    if (previous?.state !== "active") {
      // Advance one state per report; retries cannot skip control-plane states.
      if (!previous || previous.state === "verified") {
        await docs.put("installation", "status", { state: "provisioning" });
        await reportInstallation();
      }
      if (proposal.target === "main") {
        await docs.put("installation", "status", { state: "validating" });
        await reportInstallation();
      }
    }
  }
}
if (process.env.JOB_ID) await main();
