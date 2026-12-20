import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  AthenaClient,
  StartQueryExecutionCommand,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  StopQueryExecutionCommand,
} from "@aws-sdk/client-athena";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  SecretsManagerClient,
  PutSecretValueCommand,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { CodeBuildClient, StartBuildCommand } from "@aws-sdk/client-codebuild";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { KMSClient, SignCommand, GetPublicKeyCommand } from "@aws-sdk/client-kms";
import { importSPKI, exportJWK, type JWTPayload } from "jose";
import { Problem, type Documents, type Installation } from "./domain.js";
import { createHash } from "node:crypto";
import type { QueryEngine } from "./tenant.js";

export class DynamoDocuments implements Documents {
  constructor(
    private table: string,
    private db = DynamoDBDocumentClient.from(new DynamoDBClient({})),
  ) {}
  async get<T>(kind: string, id: string): Promise<T | undefined> {
    return (
      await this.db.send(
        new GetCommand({ TableName: this.table, Key: { pk: kind, sk: id }, ConsistentRead: true }),
      )
    ).Item?.data;
  }
  async put<T>(kind: string, id: string, data: T, createOnly = false) {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: kind, sk: id, data },
          ConditionExpression: createOnly ? "attribute_not_exists(pk)" : undefined,
        }),
      );
    } catch (e) {
      if ((e as Error).name === "ConditionalCheckFailedException") throw new Problem(409, "already_exists");
      throw e;
    }
  }
  async remove(kind: string, id: string) {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: { pk: kind, sk: id } }));
  }
  async removeIf(kind: string, id: string, field: string, value: string | number) {
    await this.db.send(
      new DeleteCommand({
        TableName: this.table,
        Key: { pk: kind, sk: id },
        ConditionExpression: "#data.#field = :value",
        ExpressionAttributeNames: { "#data": "data", "#field": field },
        ExpressionAttributeValues: { ":value": value },
      }),
    );
  }
  async list<T>(kind: string): Promise<T[]> {
    const rows: T[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :kind",
          ExpressionAttributeValues: { ":kind": kind },
          ExclusiveStartKey: start,
          ConsistentRead: true,
          Limit: 100,
        }),
      );
      rows.push(...(r.Items ?? []).map((i) => i.data as T));
      start = r.LastEvaluatedKey;
    } while (start);
    return rows;
  }
}
export function athenaEngine(workgroup: string): QueryEngine {
  const client = new AthenaClient({});
  return {
    async start(sql, token) {
      const r = await client.send(
        new StartQueryExecutionCommand({
          QueryString: sql,
          ClientRequestToken: token,
          WorkGroup: workgroup,
          QueryExecutionContext: { Database: "matano", Catalog: "AwsDataCatalog" },
        }),
      );
      return r.QueryExecutionId!;
    },
    async status(id) {
      const r = await client.send(new GetQueryExecutionCommand({ QueryExecutionId: id }));
      return { state: r.QueryExecution?.Status?.State, statistics: r.QueryExecution?.Statistics };
    },
    async results(id, nextToken) {
      const r = await client.send(
        new GetQueryResultsCommand({ QueryExecutionId: id, NextToken: nextToken, MaxResults: 100 }),
      );
      return {
        columns: r.ResultSet?.ResultSetMetadata?.ColumnInfo,
        rows: r.ResultSet?.Rows,
        nextToken: r.NextToken,
      };
    },
    async cancel(id) {
      await client.send(new StopQueryExecutionCommand({ QueryExecutionId: id }));
    },
  };
}
export function tenantResources(table: string, bucket: string, project: string) {
  const docs = new DynamoDocuments(table);
  const s3 = new S3Client({});
  const secrets = new SecretsManagerClient({});
  const builds = new CodeBuildClient({});
  return {
    docs,
    async validateInstallation() {
      const cf = new CloudFormationClient({});
      for (const name of [process.env.COMMON_STACK_NAME!, process.env.MAIN_STACK_NAME!]) {
        const r = await cf.send(new DescribeStacksCommand({ StackName: name }));
        if (!["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(r.Stacks?.[0].StackStatus ?? ""))
          throw new Problem(409, "stack_not_ready");
      }
      const engine = athenaEngine(process.env.QUERY_WORKGROUP!);
      const id = await engine.start(
        "SELECT 1 FROM matano_alerts WHERE matano.alert.activated = true AND ts > current_timestamp - interval '1' day LIMIT 1",
        `validation-${Date.now()}-${crypto.randomUUID()}`,
      );
      for (let n = 0; n < 10; n++) {
        const status = (await engine.status(id)) as { state: string };
        if (status.state === "SUCCEEDED") {
          const result = (await engine.results(id)) as { rows: unknown[] };
          if (result.rows.length < 2) throw new Problem(409, "recent_detection_evidence_required");
          return;
        }
        if (["FAILED", "CANCELLED"].includes(status.state)) throw new Problem(409, "validation_query_failed");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await engine.cancel(id);
      throw new Problem(409, "validation_query_timed_out");
    },
    async putRevision(id: string, files: Record<string, string>) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `revisions/${id}.json`,
          Body: JSON.stringify(files),
          ContentType: "application/json",
          IfNoneMatch: "*",
        }),
      );
    },
    async putSecret(name: string, value: string) {
      const ref = await docs.get<{ arn: string }>("secret_reference", name);
      if (!ref) throw new Problem(404, "secret_reference_not_found");
      // References are installed by the tenant deployment runner, never supplied by the browser.
      await secrets.send(new PutSecretValueCommand({ SecretId: ref.arn, SecretString: value }));
    },
    async startJob(id: string) {
      const token = createHash("sha256")
        .update(`${id}-${(await docs.get("approval", id)) ? "execute" : "prepare"}`)
        .digest("hex");
      await builds.send(
        new StartBuildCommand({
          projectName: project,
          idempotencyToken: token,
          environmentVariablesOverride: [{ name: "JOB_ID", value: id, type: "PLAINTEXT" }],
        }),
      );
    },
  };
}
export async function secretJson(arn: string) {
  const r = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: arn }));
  return JSON.parse(r.SecretString!);
}
export async function verifyInstallation(i: Installation, roleArn: string, stackArn: string) {
  if (
    !new RegExp(`^arn:aws:iam::${i.account}:role/MatanoVerification-[a-zA-Z0-9-]+$`).test(roleArn) ||
    !stackArn.startsWith(`arn:aws:cloudformation:${i.region}:${i.account}:stack/MatanoBootstrap-`)
  )
    throw new Problem(400, "invalid_bootstrap_reference");
  const sts = new STSClient({ region: i.region });
  for (const externalId of [undefined, `${i.externalId}-incorrect`]) {
    try {
      await sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: "matano-trust-check",
          ExternalId: externalId,
        }),
      );
      throw new Problem(403, "external_id_not_enforced");
    } catch (e) {
      if (e instanceof Problem) throw e;
      if ((e as Error).name !== "AccessDenied" && (e as Error).name !== "AccessDeniedException") throw e;
    }
  }
  const r = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: "matano-registration",
      ExternalId: i.externalId,
      DurationSeconds: 900,
    }),
  );
  const c = r.Credentials!;
  const cf = new CloudFormationClient({
    region: i.region,
    credentials: {
      accessKeyId: c.AccessKeyId!,
      secretAccessKey: c.SecretAccessKey!,
      sessionToken: c.SessionToken,
    },
  });
  const result = await cf.send(new DescribeStacksCommand({ StackName: stackArn }));
  const outputs = Object.fromEntries(
    (result.Stacks?.[0].Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]),
  );
  if (
    outputs.InstallationId !== i.id ||
    outputs.EnrollmentChallenge !== i.challenge ||
    !outputs.TenantApiEndpoint ||
    !outputs.RunnerPrincipalArn
  )
    throw new Problem(403, "bootstrap_binding_mismatch");
  const endpoint = validateTenantEndpoint(outputs.TenantApiEndpoint, i.region);
  if (!outputs.RunnerPrincipalArn.startsWith(`arn:aws:iam::${i.account}:role/`))
    throw new Problem(400, "invalid_runner_principal");
  return { endpoint, principalArn: outputs.RunnerPrincipalArn };
}
export function validateTenantEndpoint(value: string, region: string) {
  const endpoint = new URL(value);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !endpoint.hostname.endsWith(`.execute-api.${region}.amazonaws.com`) ||
    !/^\/[a-zA-Z0-9_-]+\/?$/.test(endpoint.pathname)
  )
    throw new Problem(400, "invalid_tenant_endpoint");
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  return endpoint.href;
}
export function kmsTokens(keyId: string) {
  const kms = new KMSClient({});
  return {
    async sign(payload: JWTPayload) {
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: keyId })).toString(
        "base64url",
      );
      const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const input = `${header}.${body}`;
      const r = await kms.send(
        new SignCommand({
          KeyId: keyId,
          Message: Buffer.from(input),
          MessageType: "RAW",
          SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256",
        }),
      );
      return `${input}.${Buffer.from(r.Signature!).toString("base64url")}`;
    },
    async jwks() {
      const r = await kms.send(new GetPublicKeyCommand({ KeyId: keyId }));
      const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(r.PublicKey!).toString("base64")}\n-----END PUBLIC KEY-----`;
      return {
        keys: [
          { ...(await exportJWK(await importSPKI(pem, "RS256"))), kid: keyId, alg: "RS256", use: "sig" },
        ],
      };
    },
  };
}
