import { Pool } from "pg";
import { jwtAuth } from "./auth.js";
import { PgControlStore } from "./database.js";
import { controlApp } from "./control.js";
import { tenantApp } from "./tenant.js";
import { athenaEngine, kmsTokens, secretJson, tenantResources, verifyInstallation } from "./aws.js";
import { stripeBilling } from "./billing.js";
export function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error(`Missing configuration: ${key}`);
  return value;
}
export async function createApp() {
  const plane = required("PLANE");
  const origin = required("PORTAL_ORIGIN");
  const common = {
    identityIssuer: required("IDENTITY_ISSUER"),
    identityAudience: required("IDENTITY_AUDIENCE"),
    platformIssuer: required("PLATFORM_ISSUER"),
    platformJwks: required("PLATFORM_JWKS"),
  };
  if (plane === "tenant") {
    const installationId = required("INSTALLATION_ID");
    return tenantApp({
      origin,
      installationId,
      tenantId: required("TENANT_ID"),
      auth: jwtAuth({
        ...common,
        installationId,
        sign: async () => {
          throw new Error("Tenant cannot issue tokens");
        },
      }),
      ...tenantResources(required("STATE_TABLE"), required("CONFIG_BUCKET"), required("RUNNER_PROJECT")),
      query: athenaEngine(required("QUERY_WORKGROUP")),
    });
  }
  if (plane !== "control") throw new Error("Unknown plane");
  const secrets = process.env.CONTROL_SECRET_ARN ? await secretJson(required("CONTROL_SECRET_ARN")) : {};
  const database = process.env.DATABASE_SECRET_ARN
    ? await secretJson(required("DATABASE_SECRET_ARN"))
    : undefined;
  const pool = new Pool(
    database
      ? {
          host: required("DATABASE_HOST"),
          port: 5432,
          database: "matano",
          user: database.username,
          password: database.password,
          ssl: true,
          max: 5,
        }
      : { connectionString: secrets.databaseUrl ?? required("DATABASE_URL"), max: 5 },
  );
  const tokens = kmsTokens(required("TOKEN_KEY_ID"));
  return controlApp({
    origin,
    auth: jwtAuth({ ...common, sign: tokens.sign }),
    store: new PgControlStore(pool),
    jwks: tokens.jwks,
    verifyInstallation,
    billing: stripeBilling(
      secrets.stripeKey ?? required("STRIPE_SECRET_KEY"),
      secrets.webhookSecret ?? required("STRIPE_WEBHOOK_SECRET"),
      required("STRIPE_PRICE_ID"),
      origin,
    ),
    releases: JSON.parse(process.env.RELEASES_JSON ?? "[]"),
    // Only the dedicated IAM-authenticated API may populate this authorizer context.
    workloadPrincipal: (request) => {
      const event = (
        request as {
          awsLambda?: { event?: { requestContext?: { apiId?: string; identity?: { userArn?: string } } } };
        }
      ).awsLambda?.event;
      if (event?.requestContext?.apiId !== process.env.WORKLOAD_API_ID) return;
      const arn = event?.requestContext?.identity?.userArn;
      return arn?.replace(/^arn:aws:sts::(\d+):assumed-role\/([^/]+)\/.+$/, "arn:aws:iam::$1:role/$2");
    },
  });
}
