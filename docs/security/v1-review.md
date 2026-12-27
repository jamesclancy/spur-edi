# Security review for v1.0 (Gate G6)

Section 17 asks that the security review be signed off before G6. This document maps each
requirement of section 15 (REQ-SEC-001 to REQ-SEC-013) to the tests, CDK assertions and CI gates
that prove it, lists the open risks, and holds the sign-off block for the human reviewer.

Each evidence item reads `` `file` › "test or step name" ``. `infra/cdk/test/g6-docs.test.ts`
fails when a REQ-SEC id has no row, a row has no evidence, or a cited file does not hold the cited
name, so a renamed or deleted test breaks the build rather than this document. The items are
examples, not the whole list: search the repository for the id to see every test that names it.

What runs where: unit and integration tests run in `pnpm verify` and `pnpm test:int` on every pull
request; CDK assertions synthesize all three environments offline; gates run in
`.github/workflows/ci.yml`. Steps that need a real account are in
[the G6 checklist](../runbooks/g6-verification.md) (Q-690).

## Requirements and evidence

| Requirement | What it asks | Evidence | Open risk |
| --- | --- | --- | --- |
| REQ-SEC-001 | Tenant isolation: RLS, tenant from the token and membership, cross-tenant tests | `apps/api/test/tenant-bootstrap.int.test.ts` › "REQ-SEC-001 REQ-DB-001 AC5 the new tenant admin sees only that tenant, whatever tenant header is sent"<br>`apps/api/test/admin.int.test.ts` › "REQ-SEC-001 a globex admin key sees only globex members"<br>`apps/api/test/mappings.int.test.ts` › "AC12 REQ-SEC-001 cross-tenant mappings"<br>`packages/search/test/query-builder.test.ts` › "REQ-SRCH-002 REQ-SEC-001 every query path has tenant filter and tenant routing" | None known. |
| REQ-SEC-002 | OIDC with Cognito, federation, MFA policy per tenant | `apps/api/test/server.test.ts` › "REQ-SEC-002 a valid token is accepted"<br>`infra/cdk/test/auth.test.ts` › "WP-603b AC3 REQ-SEC-002 Q-699 MFA is OPTIONAL with TOTP only, no SMS"<br>`infra/cdk/test/auth.test.ts` › "WP-603b AC2 CR-039 REQ-SEC-002 a provider without an email_verified mapping fails synth naming it" | MFA per tenant is not enforced (Q-699, P7 backlog); sign-in on the deployed pool is checklist step G6-03. |
| REQ-SEC-003 | Secrets in Secrets Manager with the environment key; never returned, logged or exported | `infra/cdk/test/api.test.ts` › "REQ-SEC-003 Q-692 P6 note 3 AC3 no function has SPUR_DATABASE_URL, a password or NODE_TLS_REJECT_UNAUTHORIZED"<br>`infra/cdk/test/auth.test.ts` › "WP-603b AC5 REQ-SEC-003 the client secret lands in spur/<env>/web/oidc-client and in no output or environment"<br>`apps/api/test/audit.int.test.ts` › "REQ-SEC-003 the repository rejects an unredacted image" | None known. |
| REQ-SEC-004 | S3 SSE-KMS, Aurora encrypted, TLS 1.2 or later everywhere | `infra/cdk/test/data.test.ts` › "NFR-07 REQ-SEC-004 AC1 Aurora PostgreSQL Serverless v2, major 17, encrypted with the environment key"<br>`infra/cdk/test/data.test.ts` › "REQ-SEC-004 Q-692 AC2 RDS Proxy requires TLS and authenticates only with the application secret"<br>`infra/cdk/test/analytics.test.ts` › "section 7 REQ-SEC-004 AC4 the analytics bucket is SSE-KMS with the environment key, TLS-only, versioned and expiring per config"<br>`apps/api/test/config.test.ts` › "REQ-SEC-004 SPUR_RUNTIME=aws accepts https issuer, JWKS and userinfo URLs" | The CUR export writing SSE-KMS objects is confirmed at G6 (Q-869, step G6-14). |
| REQ-SEC-005 | API keys: 32 random bytes shown once, salted hash, scoped, revocable, last used | `apps/api/test/admin.int.test.ts` › "REQ-SEC-005 api key secret shown once, stored hashed, revocable"<br>`apps/api/test/api-key-hash.test.ts` › "R-05 REQ-SEC-005 a new key is stored as sha256, authenticates and calls no scrypt" | None known. |
| REQ-SEC-006 | Inbound HTTP: API key or HMAC, optional mTLS, WAF rate limits per tenant and channel | `packages/channels/test/http-in.test.ts` › "REQ-CH-008 REQ-SEC-006 API key: correct key 202, missing or wrong 401 without store (AC2, AC10)"<br>`infra/cdk/test/edge.test.ts` › "WP-603 AC5 REQ-SEC-006 Q-694 a rate rule aggregated on the URI path, scoped to /inbound/, with the configured limit"<br>`infra/cdk/test/edge.test.ts` › "WP-603 AC6 Q-694 CloudFront sends the origin secret to the HTTP API, with caching off and all methods" | The mTLS domain has no WAF (Q-694 point 2), by decision. |
| REQ-SEC-007 | The sandbox escape suite runs on every build; compile refuses files over 1 MB | `packages/script-runtime/test/escape/bridge-flooding.test.ts` › "REQ-SCR-015 escape suite: a host read that never settles"<br>`packages/script-runtime/test/compile/size-limit.test.ts` › "REQ-SEC-007 rejects an entry of 1,048,577 bytes without invoking esbuild" | Stability of the suite under load on Lambda is part of the WP-610 step (G6-17). |
| REQ-SEC-008 | Audit of config, secret, download, resend, discard, role, counter and import actions | `apps/api/test/admin.int.test.ts` › "REQ-SEC-008 auditEvents filters by every AuditFilter field"<br>`apps/api/test/alert-rules.int.test.ts` › "REQ-ARC-006 REQ-SEC-008 WP-712 AC1 replaces the rules, publishes them and audits"<br>`packages/graphql/test/tree-audit.test.ts` › "R-07 REQ-SEC-008 REQ-API-008 an operator reading a document tree writes one artifact.view entry" | None known. |
| REQ-SEC-009 | Personal data: retention purge, per-tenant export and deletion | `infra/cdk/test/storage.test.ts` › "REQ-BLOB-003 Q-073 Q-703 AC7 tag-filtered lifecycle rules and noncurrent-version expiry"<br>`apps/api/test/bundles.int.test.ts` › "REQ-SEC-001 another tenant lists none of the bundles and exports only its own" | Per-tenant deletion and analytics export are not built (WP-609 follow-up, P7); the reviewer decides whether that blocks v1.0. |
| REQ-SEC-010 | Supply chain: lockfile, Dependabot cooldown, osv-scanner, SBOM, license allowlist | `tools/repo-checks/test/license-check.test.ts` › "REQ-SEC-010 license gate rejects GPL-3.0 dev dependency and names package and license"<br>`tools/repo-checks/test/osv-gate.test.ts` › "REQ-SEC-010 section 17 gate 6 fails a critical finding"<br>`.github/workflows/ci.yml` › "osv-scanner"<br>`.github/workflows/deploy.yml` › "CycloneDX SBOM (REQ-SEC-010)" | The SBOM is made only by the deploy workflow, which is off until `SPUR_DEPLOY_ENABLED` is set (WP-606). |
| REQ-SEC-011 | One role per Lambda, least privilege, no wildcard resources unless AWS requires them; no production credentials for agents | `infra/cdk/test/iam-audit.test.ts` › "REQ-SEC-011 WP-608c AC4 the audit walks every stack of the environment"<br>`infra/cdk/test/iam-audit.test.ts` › "REQ-SEC-011 WP-608c AC4 fails on two functions sharing a role, also across stacks"<br>`infra/cdk/test/analytics.test.ts` › "REQ-SEC-011 Q-696 AC5 the analytics role may call only firehose:PutRecordBatch on its stream" | The console server's function URL allows anyone, guarded by CloudFront's origin header (Q-775); it is the only wildcard principal on the audit's allow-list. |
| REQ-SEC-012 | Channels connect only to public addresses, checked after resolution on every connection | `packages/channels/test/destination.test.ts` › "CR-038 REQ-SEC-012 the range table names an RFC 6890 entry for every row"<br>`packages/channels/test/database.test.ts` › "REQ-SEC-012 REQ-CH-013 WP-707 AC6 under aws a private address is refused before connecting"<br>`apps/api/test/aws-wiring.test.ts` › "Q-666 REQ-SEC-012 AC8 s3 gets the AWS SDK factory without the endpoint override" | `testChannel` runs in the channel subnets through a function (Q-725); moving it to a job is P7 (Q-701). |
| REQ-SEC-013 | Email from the ID token or userinfo, stored only when verified, refreshed at sign-in | `apps/api/test/auth-profile.test.ts` › "CR-039 REQ-SEC-013 profileOf keeps only a verified email and falls back for the name"<br>`infra/cdk/test/auth.test.ts` › "WP-603b AC1 CR-039 REQ-SEC-013 the pool signs in by email, requires it, auto-verifies it and keeps an unverified change out" | None known. |

## Open risks

- **Per-tenant MFA** (REQ-SEC-002): the pool offers TOTP to every user; a tenant cannot require it
  (Q-699, P7 backlog).
- **Per-tenant deletion and analytics export** (REQ-SEC-009): retention lifecycle rules purge
  payloads, and a tenant's configuration exports as a bundle, but deleting a tenant and exporting
  its analytics rows are not built.
- **Real-account behaviour**: the CDK assertions prove what is synthesized, not what AWS accepts.
  The G6 checklist runs the account checks (key policies for SNS, SQS, Budgets and the CUR export;
  the error-rate alarm; the WAF rules) and records them in the G6 report.
- **Engine fix before G6**: a worker killed at one moment of receive could send a re-sent file's
  documents twice (Q-862). WP-608e fixes it and must be merged before G6 (step G6-01).

## Sign-off

The reviewer reads this document and the G6 report, runs or watches the checklist steps marked as
security checks, and records the decision here in the pull request that adds the G6 report.

- Reviewer:
- Date:
- Decision: (approved / approved with listed exceptions / not approved)
- Exceptions accepted, each with its owner and due date:
