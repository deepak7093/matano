import { SignatureV4 } from "@smithy/signature-v4";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { Sha256 } from "@aws-crypto/sha256-js";
import { DynamoDocuments } from "./aws.js";
import { required } from "./factory.js";
import type { State } from "./domain.js";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";

export async function reportInstallation() {
  const docs = new DynamoDocuments(required("STATE_TABLE"));
  const status = await docs.get<{ state: State }>("installation", "status");
  const url = new URL(required("INSTALLATION_REPORT_URL"));
  const pending = await docs.list<{ hour: string; acceptedSourceBytes: number }>("usage_pending");
  const usage = pending[0];
  const body = JSON.stringify({
    state: status?.state ?? "verified",
    version: required("RUNNER_RELEASE"),
    ...(usage ? { usage } : {}),
  });
  let credentials:
    | ReturnType<typeof defaultProvider>
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string } = defaultProvider();
  if (process.env.REPORTER_ROLE_ARN) {
    const r = await new STSClient({}).send(
      new AssumeRoleCommand({
        RoleArn: process.env.REPORTER_ROLE_ARN,
        RoleSessionName: "matano-runner-report",
      }),
    );
    const c = r.Credentials!;
    credentials = {
      accessKeyId: c.AccessKeyId!,
      secretAccessKey: c.SecretAccessKey!,
      sessionToken: c.SessionToken,
    };
  }
  const signer = new SignatureV4({
    credentials,
    region: required("CONTROL_REGION"),
    service: "execute-api",
    sha256: Sha256,
  });
  const signed = await signer.sign({
    method: "POST",
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    headers: { host: url.hostname, "content-type": "application/json" },
    body,
  });
  const response = await fetch(url, {
    method: "POST",
    headers: signed.headers,
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("CONTROL_REPORT_FAILED");
  const value = (await response.json()) as {
    manage: boolean;
    releases: { version: string; manifestUrl: string }[];
  };
  if (usage) {
    try {
      await docs.removeIf("usage_pending", usage.hour, "acceptedSourceBytes", usage.acceptedSourceBytes);
    } catch (e) {
      if ((e as Error).name !== "ConditionalCheckFailedException") throw e;
    }
  }
  await docs.put("entitlement", "current", { manage: value.manage, checkedAt: Date.now() });
  await docs.put("release_catalog", "current", { releases: value.releases });
  return value;
}
export const handler = reportInstallation;
