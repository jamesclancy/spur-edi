# WP-606: Migration function, RDS CA trust and the deploy pipeline
Phase: P6 · Packages: infra/cdk, apps/worker (new `src/lambda/migrate.ts` and its tests; it calls `@spur/db` `migrate` and `@spur/adapters-aws` `bootstrapSearchIndex` and `databaseUrlFromSecret`), .github/workflows (new `deploy.yml`), tools/repo-checks (workflow check) · Depends on: WP-602, WP-602b, WP-604b, WP-005
Requirements: REQ-DB-005, REQ-DB-007, REQ-SEC-004, REQ-SEC-010, REQ-SEC-011, REQ-SRCH-002 (index template from `packages/search`); section 16 "Operations" (CI/CD: main to test, tag to staging then prod after manual approval; migrations in a `migrate` Lambda before new code is switched in); section 4 (`migrate` in the VPC); P6 notes 2 and 3; Q-690, Q-692

## Goal
A `migrate` function in the application subnets applies the forward-only migrations as the owner
role (credentials from Secrets Manager, Q-692) and installs the OpenSearch index template and ISM
policy, before new code is switched in. Every function that connects to Aurora trusts the Amazon RDS
CA (P6 note 2), and no function turns certificate checks off (P6 note 3). GitHub Actions workflows
deploy main to `test` and a release tag to `staging` and then, after manual approval, `prod`, running
`migrate` first in each environment. The workflows do nothing until the spec owner enables them
(Q-690), and pull request CI never assumes an AWS role.

## Inputs
- `packages/db/src/migrate.ts` (journal runner, advisory lock, re-run is a no-op), `connectionConfigFor` (third argument names the variable), the owner and application secrets of WP-601b.
- `packages/adapters-aws` `bootstrapSearchIndex` and `openSearchTransport` (signed, WP-604); `databaseUrlFromSecret` (WP-604b).
- `.github/workflows/ci.yml` (PR checks); section 16 "Operations".
- P6 note 2 (the RDS CA: `NODE_EXTRA_CA_CERTS` to a CA bundle, or `sslrootcert` in the URL) and note 3 (never `NODE_TLS_REJECT_UNAUTHORIZED=0`).

## Deliverables
1. **Migrate entry** `apps/worker/src/lambda/migrate.ts` (apps may depend on both `@spur/db` and `@spur/adapters-aws`; `packages/db` stays free of the AWS SDK): a Lambda handler that takes `{ "command": "migrate" }` (default) and runs the migrations through the owner secret, then `bootstrapSearchIndex` on the signed transport; returns applied ids and the search bootstrap result; logs no URL or secret. Re-running applies nothing (REQ-DB-007). Tenant creation is WP-606b.
2. **`migrate` function** in the application subnets with the migrate security group (allowed to the cluster writer directly, as migrations need a stable session for the advisory lock), timeout from config, reserved concurrency 1, IAM for the owner secret, the domain's HTTP actions and KMS.
3. **RDS CA trust**: every function that connects to Aurora (`api`, `migrate`) trusts the RDS CA: either `NODE_EXTRA_CA_CERTS` pointing at the CA file the `nodejs24.x` runtime documents, or a committed public RDS CA bundle shipped in the asset; the builder records which and why in the PR (P6 note 2).
4. **TLS guard**: an infra test fails if any function's environment sets `NODE_TLS_REJECT_UNAUTHORIZED`, or a database URL with `sslmode` weaker than `verify-full` (P6 note 3, REQ-SEC-004).
5. **Deploy workflows**: `deploy.yml` (push to main → `test`; tag `v*` → `staging`, then `prod` in a GitHub environment with required reviewers). Each job checks `vars.SPUR_DEPLOY_ENABLED == 'true'` and otherwise ends with a notice; assumes the environment's role through GitHub OIDC (`id-token: write` only in deploy jobs); runs `cdk deploy` for the stacks, invokes `migrate` and fails on its error before switching function aliases to the new version; produces the CycloneDX SBOM as a build artifact (REQ-SEC-010). No long-lived AWS keys.
6. **Expand-then-contract guard**: the deploy order (migrate, then code) is encoded in the workflow, and `docs/runbooks/deploy.md` explains fix-forward (REQ-DB-005, REQ-DB-007).
7. **Workflow tests**: a repo check that parses the workflow YAML and asserts the guards (enabled flag, OIDC only, no secrets in PR workflows, approval environment for `prod`, migrate before alias switch).

## Acceptance criteria
- [ ] AC1 Unit test: the migrate handler applies pending migrations once, a second run applies nothing, and the index template and ISM policy are installed; with a fake secret reader, no log line contains the URL or password (REQ-DB-007, Q-692).
- [ ] AC2 Integration test (compose Postgres and OpenSearch): the handler migrates an empty database and bootstraps the index, and a second invocation is a no-op (REQ-DB-007).
- [ ] AC3 The `migrate` function runs in the application subnets with reserved concurrency 1 and may read only the owner secret (REQ-SEC-011).
- [ ] AC4 `api` and `migrate` trust the RDS CA as the PR documents; the assertion test checks the variable or bundle is present for both (P6 note 2, REQ-SEC-004).
- [ ] AC5 The infra test fails when any function sets `NODE_TLS_REJECT_UNAUTHORIZED` or a weak `sslmode`, and passes on the real stacks (P6 note 3).
- [ ] AC6 The deploy workflow deploys main to `test` and tags to `staging` then `prod` behind a required-reviewer environment; each job does nothing unless `SPUR_DEPLOY_ENABLED` is `true`; only deploy jobs request `id-token: write`; the repo check proves each point (section 16, Q-690).
- [ ] AC7 In the workflow, `migrate` runs and must succeed before function aliases move to the new version (section 16, REQ-DB-005).
- [ ] AC8 Pull request CI still runs with no AWS credentials and no OIDC role (Q-690).

## Test plan
- `apps/worker` unit and integration tests for the handler; infra assertion tests; a repo-check test over the workflows.

## Out of scope
- Tenant creation (WP-606b). Running the workflows against real accounts (Q-690). Changing migrations or the frozen `packages/db/schema`.

## Size
About 800 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
