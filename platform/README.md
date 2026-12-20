# Matano tenant platform

An implementation of the tenant-facing SaaS control plane and tenant-local
management API. Existing Matano storage and processing stacks are not replaced.

**Status:** platform code is locally testable. This is not a production-qualified
Matano release: native pipeline runtime upgrades, image qualification, Stripe
test-mode integration, and a real two-account pilot remain release gates.

## Local development

Use Node 24 in CI/production (Node 20.19 can run the local checks).

```sh
cd platform
npm ci
npm run build
npm test
```

`npm run generate:api` regenerates `contracts/openapi.json` and the shared
TypeScript API models. Check in both outputs when changing public interfaces.

The suite exercises the HTTP handlers, PostgreSQL RLS using embedded PostgreSQL,
deployment locking and approval binding, billing restrictions, and both CDK
stacks. It does not require AWS credentials. Build before infrastructure tests
so Lambda and portal assets exist.

For a UI preview, copy `config.example.json` to `ui/public/config.json`, replace
the public connection values, and run `npm run dev:ui`. Configure the Cognito
client callback/logout URLs for localhost when using a development user pool.
Tokens and query results are held only in memory; reloading requires login.
Only OAuth state and the PKCE verifier use session storage, and are removed
when the callback is consumed. No demonstration authentication bypass exists.

For a local API, export the variables in `.env.example`, run `npm run migrate`
against a development database, then `npm run dev`. Production provisioning
creates a separate database login with no superuser or RLS-bypass privileges;
do not use the migration owner as a production API login.

## Layout

- `src/control.ts`: organization, membership, onboarding, billing and workload API.
- `src/tenant.ts`: direct-data API, investigations, revisions, proposals and approvals.
- `src/database.ts`, `migrations/`: PostgreSQL transactional tenant scope and RLS.
- `src/aws.ts`: DynamoDB, Athena, secrets, verification and KMS adapters.
- `src/deployment.ts`, `src/runner.ts`: locked change-set preparation/execution.
- `src/installation.ts`, `src/meter.ts`: IAM-authenticated heartbeats and numeric usage.
- `ui/`: tenant portal; `infra/`: independent CDK application.

See [deployment and recovery](../docs/control-plane/OPERATIONS.md),
[API contract](../docs/control-plane/API.md), and
[implementation status](../docs/control-plane/IMPLEMENTATION.md).

## Trust boundary

The SaaS backend stores management metadata, memberships, subscription state,
release metadata, and observational aggregate usage. Tenant security data,
configuration, secrets, deployment details and investigation records stay in
the tenant account. Browsers call its API directly. HTTP request logging and
API Gateway payload tracing are disabled; no analytics/session-replay SDK is
included. Do not add payload logging to either plane.

Central identity, the platform token-signing service, approved runner images,
and the SaaS-delivered JavaScript remain trusted. Data residency does not mean
provider-inaccessible data. The verifier has only bootstrap DescribeStacks
access; it cannot query Athena or read tenant S3 objects or secrets.

## Deliberate v1 limits

- One installation per organization and AWS account/region. Fixed Matano Glue
  and workgroup names prevent treating project labels as isolation boundaries.
- Fixed monthly subscription. Usage is observational, not an invoice input.
- Configuration editor accepts a JSON map of Matano file paths; complete
  revisions are capped at 300 KB to fit DynamoDB records. Python execution is
  never part of API validation; deployment synthesis happens in CodeBuild.
- SQL accepts read-only SELECT/WITH statements without comments, multiple
  statements, or write keywords. Read-only IAM is the authoritative boundary;
  the conservative lexical filter may reject valid SQL containing those words.
- Secret aliases must be seeded by a tenant administrator and their ARNs must
  be included in the bootstrap allowlist. Existing secrets are never read back.
- Release images are pinned by digest. Each installed runner supports its
  packaged release; changing the runner image requires a tenant-approved
  bootstrap stack update. Destructive pipeline changes require manual review.
- Existing queries belong to their submitter. Workflow records are shared
  inside the installation according to role.
- No operator UI, SCIM, multi-region replication, usage overages, or private
  browser connectivity in v1. Corporate identity federation is configured in
  Cognito; the default stack provisions native accounts with required OTP MFA.
