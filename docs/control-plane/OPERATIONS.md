# Deploying and operating the tenant platform

## Production gates

Do not onboard production data until all of these are complete:

1. Upgrade and rebuild the legacy processing release for supported runtimes.
   The checkout still targets Python 3.9/PyO3 0.18, Java 11 and older custom
   runtimes. Python 3.12 requires a matching rebuilt extension and compatible
   PyO3/pythonize versions, not just a Lambda runtime edit. Qualify the native
   build, connector compatibility, Iceberg operations, detections and alert delivery.
2. Produce a tenant-approved runner image pinned by ECR digest. It must have
   Node 24, this platform's `runner.mjs` at `/opt/platform/runner.mjs`, the
   qualified Matano repository at `/opt/matano`, compiled infra, dependency
   tree, native assets at `/opt/matano/local-assets`, and a CDK CLI supporting
   `--method=prepare-change-set`. Set `RUNNER_RELEASE` to its packaged version.
   After `npm run build`, build the wrapper from the repository root with
   `docker build -f platform/Dockerfile.runner --build-arg MATANO_RELEASE_IMAGE=YOUR_QUALIFIED_BASE -t YOUR_RUNNER .`.
3. Run the two-account pilot below and the Stripe test-mode scenarios.

The old processing stacks have deliberately not had their resource identities
or runtime labels silently rewritten by the new platform code.

## Control plane installation

From `platform`, run `npm ci`, `npm run build`, and `npm test`.
Bootstrap CDK in the provider account using the deployment operator's own AWS
session. Prepare a Secrets Manager secret with JSON `stripeKey` and
`webhookSecret`, a fixed recurring Stripe price, a configured billing customer
portal, and a unique Cognito hosted-login prefix.

```sh
npx cdk deploy --app 'npx tsx infra/app.ts' -c plane=control \
  --parameters BillingSecretArn=YOUR_SECRET_ARN \
  --parameters StripePriceId=YOUR_MONTHLY_PRICE_ID \
  --parameters LoginDomainPrefix=YOUR_UNIQUE_PREFIX
```

This creates billable resources including RDS, NAT, Lambda, API Gateway,
CloudFront, Cognito and retained storage. Review the synthesized template and
change set first. The migration custom resource creates the schema and a
separate non-owner, non-BYPASSRLS database login. The runtime has no access to
the admin DB secret. Required OTP MFA applies to default Cognito users.

Configure Stripe to POST subscription and invoice events to
`CONTROL_API/prod/v1/billing/webhook`; retain the exact signing secret in
Secrets Manager. The five-minute reconciliation task repairs missed events.
Rotate credentials through an explicit deployment; DB application-password
rotation also requires updating the database role, not just the secret value.

Record PortalUrl, IdentityIssuer, IdentityAudience, PlatformJwks,
ControlApiRoleArn, InstallationReportUrl and InstallationReportArn outputs.
The portal's public `config.json` is published during deployment.

## Tenant enrollment

1. Tenant owner signs in, creates an organization, subscribes, and registers
   the account/region. Save the installation UUID, challenge and external ID.
2. Tenant administrator bootstraps CDK locally in the customer account. Use
   their own AWS session; never upload AWS access keys to SaaS.
3. Deploy `-c plane=tenant -c stackName=MatanoBootstrap-INSTALLATION_ID` with
   all template parameters from the registration and provider outputs.
   Inspect `npx cdk synth --app 'npx tsx infra/app.ts' -c plane=tenant` for the
   full parameter list. Use planned bucket names for fresh installs; bucket
   imports do not create or take ownership of the processing buckets.
4. Supply an approved runner ECR digest, release version, exact common/main
   stack names, connector secret ARN allowlist, and `BatcherLogGroupName=DISABLED`
   until the pipeline's log group exists. For an installation with no secrets,
   use a reserved unused ARN in the tenant account until real references exist.
5. Verify the resulting bootstrap ARN and verification role in the portal.
   Only `MatanoBootstrap-*` stack names and `MatanoVerification-*` role names
   are accepted. Both missing and incorrect external IDs must fail.
6. Seed each `secret_reference` DynamoDB record using tenant-admin AWS access:
   `pk=secret_reference`, `sk=ALIAS`, `data={arn:EXACT_CONNECTOR_SECRET_ARN}`.
   The ARN must also be in ConnectorSecretArns. The browser can then write a
   new value through the tenant API; it cannot read an existing value.
7. Submit a full Matano revision through the portal. Prepare/review/approve
   **common** first, then **main**, each as a separate exact change set. The
   runner uses `--exclusively` so stack dependencies cannot deploy unapproved.
8. Existing installs use their original stack names, bucket names, project
   label and configuration. Include the matching ProjectLabel bootstrap parameter when enrolling a labeled deployment. Always review replacement
   operations before any migration. Destructive replacements are blocked.
9. Update the bootstrap's batcher log-group parameter after processing exists
   to attach observational metering. Confirm subscriber limits on the log group.
10. Ingest a sample event that activates a detection and verify alert delivery
    in the configured destination. The portal validation action checks stack
    health and recent activated alerts; destination delivery is a separate
    manual pilot gate. A heartbeat advances the control registry to active.

Initial deployment uses the local CDK CLI to publish customer-account assets;
a one-click CloudFormation launch-link distribution is not yet packaged.
The platform does not create an ECR image or a billing price on your behalf.

## Recovery and suspension

- Failed onboarding: fix the failed prerequisite and retry the same registration.
  Registrations cannot be rebound to another account/region.
- Failed preparation: create a new proposal with a new idempotency key after
  correcting its revision. CodeBuild logs contain details only in the tenant account.
- Failed approval build submission: retry the identical approval through the
  portal; the immutable binding is retained and build submission is idempotent.
  A different binding is rejected. Never edit a stored approval.
- Crashed deployment lock: inspect the referenced build and CloudFormation
  status first. Only after both are stopped, remove `pk=lock,sk=deployment`
  using tenant-admin AWS access. No automatic lock timeout is provided.
  An uncertain execution outcome records `blocked` and retains the lock; do
  not clear it until CloudFormation is confirmed terminal.
- Emergency user denial: write `pk=denied_user,sk=COGNITO_SUB,data={}` in the
  tenant table. This blocks already-issued access tokens immediately.
- SaaS outage: processing, detections, forwarding and maintenance keep running.
  New management operations fail closed and browser access ends at token expiry.
- Subscription overdue: seven-day grace period, then block new management
  actions. Existing processing and investigation access continue. Cancellation
  does not delete infrastructure or automatically stop AWS costs.
- Offboarding: cancel through Billing, call the owner-only disconnect operation,
  then remove the tenant verification trust and reporting schedule locally.
  Disconnect retains data and existing pipelines. Separate tenant-controlled
  deletion is required to remove data. The API has no delete-data operation.

## Pilot acceptance and monitoring

Use two tenant accounts and two organizations. Check wrong-tenant tokens,
cross-user query IDs, billing-only roles, expired tokens, revoked memberships,
wrong external IDs, duplicate webhooks, expired approvals, deployment races,
and retained resources across upgrade/rollback. Search provider logs and DB
for a unique synthetic security-event marker; it must appear only in the
browser and tenant account.

Run a SaaS outage while confirming ingestion/detection/alert delivery. Restore
it and check heartbeat/usage catch-up. Usage snapshots are monotonic per hour,
deduplicated, and explicitly not used for invoices. Late log records update the
same hour. Missing hours mean pending/unknown usage, never an assumed zero.

CloudWatch alarms cover control API 5xx and reporter errors. Operator runbooks
must also watch CodeBuild failures, stale heartbeats, billing reconciliation
errors, and RDS capacity. Alarm notification destinations are deployment
configuration; no external messages are sent by the local implementation.
