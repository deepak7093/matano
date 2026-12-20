import { writeFile } from "node:fs/promises";
import openapiTS, { astToString } from "openapi-typescript";
import { format } from "prettier";
const string = { type: "string" };
const uuid = { type: "string", format: "uuid" };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const schemas = {
  Error: object({ error: string }),
  Organization: object({
    id: uuid,
    name: string,
    role: { type: "string", enum: ["owner", "administrator", "analyst", "viewer", "billing"] },
  }),
  AccessToken: object({
    token: string,
    endpoint: { type: "string", format: "uri" },
    expiresIn: { type: "integer" },
  }),
  Installation: object(
    {
      id: uuid,
      account: string,
      region: string,
      state: { type: "string", enum: ["pending", "verified", "provisioning", "validating", "active"] },
      endpoint: string,
      version: string,
      lastSeen: { type: "number" },
      disconnected: { type: "boolean" },
    },
    ["id", "account", "region", "state"],
  ),
  QueryInput: object({ sql: string }),
  QueryId: object({ id: string }),
  QueryResults: object(
    {
      columns: { type: "array", items: { type: "object", additionalProperties: true } },
      rows: { type: "array", items: { type: "object", additionalProperties: true } },
      nextToken: string,
    },
    [],
  ),
  Revision: object({ files: { type: "object", additionalProperties: string } }),
  Approval: object({ release: string, revision: string, changeSet: string, expiresAt: { type: "number" } }),
  ProposalInput: object(
    {
      revision: uuid,
      release: string,
      target: { type: "string", enum: ["common", "main"], default: "main" },
    },
    ["revision", "release"],
  ),
  Subscription: object(
    {
      customerId: string,
      subscriptionId: string,
      status: string,
      overdueSince: { type: ["number", "null"] },
    },
    ["customerId", "status", "overdueSince"],
  ),
};
const paths: Record<string, Record<string, unknown>> = {};
function route(
  plane: "control" | "tenant",
  method: string,
  path: string,
  input?: unknown,
  response: unknown = {},
  status = 200,
  idempotent = false,
) {
  const parameters = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({
    name: m[1],
    in: "path",
    required: true,
    schema: string,
  }));
  if (idempotent) parameters.push({ name: "Idempotency-Key", in: "header", required: true, schema: string });
  (paths[path] ??= {})[method] = {
    tags: [plane],
    operationId: `${plane}_${method}_${path.replace(/[^\w]/g, "_")}`,
    security: [{ bearer: [] }],
    parameters,
    ...(input ? { requestBody: { required: true, content: { "application/json": { schema: input } } } } : {}),
    responses: {
      [status]: { description: "Success", content: { "application/json": { schema: response } } },
      default: { description: "Request rejected", content: { "application/json": { schema: ref("Error") } } },
    },
  };
}
const org = "/v1/organizations/{tenantId}";
route("control", "get", "/v1/organizations", undefined, { type: "array", items: ref("Organization") });
route("control", "post", "/v1/organizations", object({ name: string }), object({ id: uuid }));
route("control", "get", `${org}/members`);
route(
  "control",
  "put",
  `${org}/members/{userId}`,
  object({ role: (schemas.Organization.properties as Record<string, unknown>).role }),
);
route("control", "delete", `${org}/members/{userId}`);
route(
  "control",
  "post",
  `${org}/invitations`,
  object({
    email: { type: "string", format: "email" },
    role: (schemas.Organization.properties as Record<string, unknown>).role,
  }),
);
route("control", "post", `${org}/accept-invitation`, object({ token: string }));
route("control", "get", `${org}/installations`, undefined, { type: "array", items: ref("Installation") });
route(
  "control",
  "post",
  `${org}/installations`,
  object({ account: string, region: string }),
  ref("Installation"),
);
route(
  "control",
  "post",
  `${org}/installations/{installationId}/verify`,
  object({ roleArn: string, stackArn: string }),
  ref("Installation"),
);
route("control", "post", `${org}/installations/{installationId}/access-token`, undefined, ref("AccessToken"));
route("control", "post", `${org}/installations/{installationId}/disconnect`);
route("control", "get", `${org}/billing`, undefined, ref("Subscription"));
for (const action of ["checkout", "portal"])
  route("control", "post", `${org}/billing/${action}`, undefined, object({ url: string }));
for (const name of ["releases", "usage", "audit"]) route("control", "get", `${org}/${name}`);
route("tenant", "post", "/v1/queries", ref("QueryInput"), ref("QueryId"), 202, true);
route("tenant", "get", "/v1/queries/{id}");
route("tenant", "get", "/v1/queries/{id}/results", undefined, ref("QueryResults"));
(paths["/v1/queries/{id}/results"].get as { parameters: unknown[] }).parameters.push({
  name: "nextToken",
  in: "query",
  schema: string,
});
route("tenant", "post", "/v1/queries/{id}/cancel");
route("tenant", "get", "/v1/alerts");
for (const kind of ["investigation", "saved_search"]) {
  route("tenant", "get", `/v1/${kind}`);
  route(
    "tenant",
    "post",
    `/v1/${kind}`,
    object(
      {
        id: uuid,
        title: string,
        content: string,
        status: { type: "string", enum: ["open", "investigating", "closed"] },
        assignee: string,
      },
      ["title", "content"],
    ),
  );
}
route("tenant", "get", "/v1/revisions");
route("tenant", "post", "/v1/revisions", ref("Revision"), object({ id: uuid }));
route("tenant", "put", "/v1/secrets/{name}", object({ value: string }));
route("tenant", "get", "/v1/proposals");
route("tenant", "post", "/v1/proposals", ref("ProposalInput"), object({ id: string }), 202, true);
route("tenant", "post", "/v1/proposals/{id}/approve", ref("Approval"), object({ id: string }), 202);
route("tenant", "post", "/v1/installation/validate");
route("tenant", "get", "/v1/audit");
const schema = {
  openapi: "3.1.0",
  info: {
    title: "Matano tenant platform APIs",
    version: "0.1.0",
    description:
      "Paths tagged control use the SaaS base URL; paths tagged tenant use the registered tenant API base URL. Billing webhooks and IAM workload reports are server integrations documented separately.",
  },
  paths,
  components: {
    schemas,
    securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
  },
};
await writeFile(new URL("./openapi.json", import.meta.url), JSON.stringify(schema, null, 2) + "\n");
const types = await openapiTS(new URL("./openapi.json", import.meta.url));
await writeFile(
  new URL("../src/api-types.ts", import.meta.url),
  await format(astToString(types), { parser: "typescript", printWidth: 120 }),
);
