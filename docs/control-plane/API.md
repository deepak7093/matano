# Platform API contract

All endpoints use JSON and `/v1`. Errors are `{ "error": "stable_code" }`;
400 is invalid input, 401 authentication failure, 402 a management entitlement
restriction, 403 authorization failure, 404 missing/hidden object, and 409 a
conflict. Internal errors expose no exception text or event data.

Control requests use a Cognito ID token issued for the portal client. Tenant
requests use the installation access token returned by the control API; its
audience is exactly the installation UUID, with a 300-second lifetime. Public
keys are at `/.well-known/jwks.json` on the control API, not on the portal CDN.

## Control plane

| Method/path | Request | Response/access |
|---|---|---|
| GET `/organizations` | — | Current user's `{id,name,role}[]` |
| POST `/organizations` | `{name}` | `{id}`; authenticated user becomes owner |
| GET `/organizations/:tenantId/members` | — | Membership list; owner |
| PUT `/organizations/:tenantId/members/:userId` | `{role}` | Role change; owner; cannot demote last owner |
| DELETE `/organizations/:tenantId/members/:userId` | — | Revoke membership; cannot remove last owner |
| POST `/organizations/:tenantId/invitations` | `{email,role}` | One-time `{token,expiresIn}`; owner shares privately |
| POST `/organizations/:tenantId/accept-invitation` | `{token}` | Verified identity email must match; 24-hour expiry |
| GET `/organizations/:tenantId/installations` | — | Installation metadata; member |
| POST `/organizations/:tenantId/installations` | `{account,region}` | Registration UUID, challenge and external ID; owner, paid |
| POST `/organizations/:tenantId/installations/:id/verify` | `{roleArn,stackArn}` | Verified installation; owner, paid |
| POST `/organizations/:tenantId/installations/:id/access-token` | — | `{token,endpoint,expiresIn}`; member |
| POST `/organizations/:tenantId/installations/:id/disconnect` | — | Disconnect central access, retain resources; owner |
| GET `/organizations/:tenantId/billing` | — | Subscription; owner/billing |
| POST `/organizations/:tenantId/billing/checkout` | — | Hosted Checkout `{url}` |
| POST `/organizations/:tenantId/billing/portal` | — | Hosted billing portal `{url}` |
| GET `/organizations/:tenantId/releases` | — | Product release metadata |
| GET `/organizations/:tenantId/usage` | — | Hourly observational usage snapshots |
| GET `/organizations/:tenantId/audit` | — | Administrative audit; owner |
| POST `/billing/webhook` | Exact Stripe payload + `Stripe-Signature` | Durable deduplicated acknowledgement |

Installation report endpoint: POST `/v1/installation/report` on the **separate
IAM-authenticated API**. SigV4 caller ARN and API ID are verified by AWS and
bound to the installation registry. Body is `{state,version?,jobId?,errorCode?,
usage?:{hour,acceptedSourceBytes}}`. State transitions are ordered; error codes
are fixed enums. No free-form diagnostics are accepted. Repeated usage hours
replace a snapshot using the largest observed count, never increment totals.

## Tenant data plane

| Method/path | Request | Behavior |
|---|---|---|
| POST `/queries` | `{sql}` + `Idempotency-Key` | 202 `{id}`; analyst+; same key/body retries safely |
| GET `/queries/:id` | — | Submitter-only state and scan statistics |
| GET `/queries/:id/results` | Optional `nextToken` query parameter | Submitter-only paginated `{columns,rows,nextToken}` |
| POST `/queries/:id/cancel` | — | Submitter-only cancellation |
| GET `/alerts` | — | Default alert table/query metadata |
| GET/POST `/investigation` | POST `{id?,title,content,status?,assignee?}` | Shared tenant-local investigation workflow |
| GET/POST `/saved_search` | POST `{id?,title,content}` | Shared tenant-local saved queries |
| GET/POST `/revisions` | POST `{files:{path:content}}` | Immutable full configuration revision; admin+ |
| PUT `/secrets/:name` | `{value}` | Update registered alias without reading existing value |
| GET `/proposals` | — | Tenant-local proposal list and detailed diffs |
| POST `/proposals` | `{revision,release,target:"common"|"main"}` + `Idempotency-Key` | 202 `{id}`; prepares change set only |
| POST `/proposals/:id/approve` | `{release,revision,changeSet,expiresAt}` | 202; exact binding required; admin+ |
| POST `/installation/validate` | — | Checks stacks and recent activated detection evidence; admin+ |
| GET `/audit` | — | Tenant-local action history; admin+ |

Proposal lifecycle: `preparing → ready → running → succeeded|failed|blocked`.
An immutable approval binds the release, revision, exact change-set ARN and
expiry. The runner verifies it immediately before execution. There is one
installation-wide deployment lock. No lease expiry can allow two deployments
to overlap; crashed jobs need explicit tenant-admin recovery.

Configuration paths are restricted to `matano.config.yml` and source/detection/
integration files beneath supported directories. Full schema/synthesis errors
stay in tenant CodeBuild logs. Source credentials must not be put in config.

The versioned OpenAPI contract is `platform/contracts/openapi.json`. Regenerate
it and the shared TypeScript types with `npm run generate:api`. The portal
uses these generated models through `platform/ui/client.ts`. IAM workload
reports and Stripe webhooks are separate server integration contracts above.
Adapter interfaces in `domain.ts`, `control.ts` and `tenant.ts` define the
testable implementation boundary.
