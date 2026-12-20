# Tenant control plane implementation ledger

Approved design: SaaS tenant portal; direct browser-to-tenant data access;
tenant-approved deployments; fixed monthly subscription; AWS paid by tenant.

## Implemented and locally verified

- [x] Identity integration, tenant registry, PostgreSQL RLS and administrative audit.
- [x] Resumable onboarding state machine and IAM-bound installation reporting.
- [x] Tenant-local API, query ownership, configuration and investigations.
- [x] Revision-bound approvals and tenant-local deployment runner.
- [x] Stripe adapter, reconciliation, entitlements and observational usage code.
- [x] Tenant portal, separate CDK stacks, OpenAPI/types and operational runbooks.
- [x] Automated tests, build, infrastructure synthesis and independent review.

## Outstanding delivery gates

- [ ] Legacy runtime migrations and rebuilt Python/Rust/Java processing assets.
- [ ] Independently qualified base processing image and built/tested runner image.
- [ ] One-click onboarding template/asset distribution (local CDK enrollment exists).
- [ ] Isolated detection test execution before deployment approval.
- [ ] Live Stripe test-mode webhooks, payments and cancellation qualification.
- [ ] Fresh-account ingestion/detection/alert qualification and two-account pilot.
- [ ] Full product workflows beyond the initial forms and configuration editor.

## Decisions and environment

- Work on feature branch `feat/tenant-control-plane` in the current checkout.
- New platform services are isolated from legacy CDK dependency versions.
- No AWS deployment, Stripe resource creation, email or publication is implied
  by local implementation. Live qualification requires account configuration.
- Local Node is 20.19; production platform runtime is Node 24. Docker daemon,
  Rust and the full native data-plane build toolchain are unavailable locally.
- Legacy runtime upgrades must be qualified with native builds before production;
  do not mark the existing pipeline qualified by changing runtime identifiers alone.

## Verification

Executed locally on 2026-12-20:

- `npm run generate:api`: passed; generated OpenAPI and shared TypeScript models.
- `npm run build`: passed, including TypeScript, React/Vite and five Lambda/job bundles.
- `npm test`: **24 passed, 0 failed, 0 skipped**. Includes embedded PostgreSQL RLS,
  both infrastructure templates, cross-tenant/user access, billing restrictions,
  locking, approval integrity, idempotency and all review regression tests.
- `npm run synth -- --context plane=control --output /private/tmp/matano-control-synth --no-lookups --quiet`: passed.
- `npm run synth -- --context plane=tenant --output /private/tmp/matano-tenant-synth --no-lookups --quiet`: passed.
- Browser smoke with mocked identities/accounts: login callback, tenant overview,
  direct tenant query and result fetching; **no query payload went to control API**.
  At 390px viewport, no horizontal overflow. This is routing evidence, not a live
  cross-account residency claim.
- No AWS resources, Stripe prices/customers, emails or production deployments created.

## Independent review and fixes

Read-only independent review found four important defects. Each is fixed with
a regression test observed failing before the fix and passing afterward:

1. Preserve `/prod/` in verified API Gateway URLs.
2. Fetch all change-set pages before display and destructive-change checks.
3. Keep the deployment lock and `blocked` state on uncertain execution outcomes;
   release only after confirmed completion/terminal failure.
4. Retry identical approvals after CodeBuild submission failure; reject rebinding.

Final regression suite: 24/24. Reviewer assessed this as a development increment,
not production ready. No minor findings were deferred by that review.

## Rulings made during implementation

- Ruling: keep the legacy pipeline unchanged until native builds can be qualified;
  runtime-identifier edits alone would misrepresent compatibility. Cost: production
  onboarding remains blocked on that migration and image qualification.
- Ruling: provide local tenant-controlled CDK enrollment and digest-pinned image
  packaging before a one-click distribution. Cost: tenant administrators must
  perform manual bootstrap and image setup.
- Ruling: do not claim offline detection testing exists when only revision
  validation/synthesis is implemented. Cost: detector testing remains a release
  gate; the portal is not yet a complete replacement for the development workflow.
