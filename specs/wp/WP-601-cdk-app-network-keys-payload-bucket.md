# WP-601: CDK app, network with NAT Elastic IPs, KMS key and payload bucket
Phase: P6 · Packages: infra/cdk (new), pnpm-workspace.yaml, turbo.json, packages/tracking (`test/key-boundary.test.ts` only, if its infra scan needs adjusting) · Depends on: WP-001, WP-009
Requirements: REQ-ARC-004, REQ-SEC-003, REQ-SEC-004, REQ-SEC-011, REQ-SEC-012 (network layer, CR-038 option 3), REQ-BLOB-001, REQ-BLOB-003, NFR-07, NFR-12, NFR-10 (cost allocation tags); section 4 "AWS topology"; section 6 `infra/cdk/`; ADR-008; CR-038; Q-073, Q-690, Q-701, Q-703

## Goal
`infra/cdk` exists as a workspace package: a CDK v2 TypeScript app whose stacks synthesize offline for
the `test`, `staging` and `prod` environments from a validated environment config. This package lays
the foundation every later P6 package builds on: one VPC per environment across at least two
Availability Zones, a NAT gateway with an Elastic IP per AZ (the fixed source addresses partners
allowlist), application and channel subnets with the CR-038 network controls, gateway endpoints for S3
and DynamoDB, the environment's customer-managed KMS key, and the payload bucket with encryption,
versioning, TLS-only access and tag-based retention lifecycle rules. Nothing is deployed; every
criterion is proven by synth and assertion tests (Q-690).

## Inputs
- Section 4 "AWS topology", section 6 (`infra/cdk/` stacks: network, data, tracking, search, api, workers, inbound, web, auth, observability), section 7 "Object storage layout", REQ-BLOB-003.
- ADR-008 (CDK v2; CDK and AWS SDK imports only in `infra/` and `packages/adapters-aws`).
- CR-038 Decision and Q-701 (channel subnets, NACLs, no metadata-service work for Lambda).
- Q-703 (retention classes by object tag; staging uploads expire after one day, Q-073).
- `packages/tracking/test/key-boundary.test.ts` already scans `infra/` for tracking key literals; infra code must never build `T#` keys.

## Deliverables
1. **Package** `infra/cdk` (`@spur/infra-cdk`, private, MIT): `aws-cdk-lib` and `constructs` (Apache-2.0, allowed by ADR-008) and the `aws-cdk` CLI as a dev dependency; added to `pnpm-workspace.yaml` (`infra/*`) and the catalog; `typecheck`, `lint`, `test` and `synth` scripts; `pnpm verify` runs its tests.
2. **Environment config** `src/config/`: a Zod schema and one file per environment (`test`, `staging`, `prod`) with account id and region placeholders (real values come from CDK context or environment variables at deploy time, never committed secrets), AZ names (explicit, so synth needs no lookups), VPC CIDR, NAT count, payload and archive retention days, noncurrent-version expiry, deletion protection and removal policies (retain in `staging` and `prod`). Invalid config fails synth with a message naming the field.
3. **App entry** `bin/spur.ts`: builds the stacks for the environment named by context `env`; stack names `spur-<env>-<stack>`; every resource tagged `spur:env` and `spur:component` (cost allocation, NFR-10).
4. **Keys stack**: one customer-managed KMS key per environment with rotation on, an alias `alias/spur-<env>`, and a key policy without wildcard principals (REQ-SEC-003, REQ-SEC-011). Exported for later stacks.
5. **Network stack**: VPC with public subnets (NAT gateways, one per AZ, each with an Elastic IP), application subnets (API, `migrate`) and channel subnets (`poll-channel`, `job-deliver`) per Q-701: channel subnets route out only through NAT and their NACL denies outbound traffic to the VPC CIDR and the REQ-SEC-012 private ranges except the VPC resolver; gateway endpoints for S3 and DynamoDB; security groups exported for later stacks (API, migrate, channel functions, RDS Proxy placeholder). The Elastic IP addresses are stack outputs so WP-602b can set `SPUR_EGRESS_ADDRESSES` (REQ-ARC-004).
6. **Storage stack**: payload bucket `spur-<env>-payloads` (name overridable in config because bucket names are global): SSE-KMS with the environment key and bucket keys on, block public access, `aws:SecureTransport` deny, TLS 1.2 minimum (REQ-SEC-004), versioning on (NFR-12), object ownership enforced, CORS for presigned PUT and GET from the console origin (from config), and tag-filtered lifecycle rules per Q-703 (`payload`, `staging` 1 day, `archive` required in config with no default, noncurrent versions). Mark the archive rule `// Q-703` (decided: no default archive retention; each environment must set it).
7. **Test helpers** `test/synth.ts`: synthesizes an environment with fixed dummy account ids, no credentials and no context lookups.
8. `infra/cdk/README.md`: how to synth, the environment config, and that deploys are human-run (Q-690).

## Acceptance criteria
- [ ] AC1 `pnpm --filter @spur/infra-cdk synth -c env=test` (and `staging`, `prod`) succeeds offline with no AWS credentials and no context lookups; a test runs the same synth for all three (ADR-008, Q-690).
- [ ] AC2 Each environment's VPC spans the configured AZs (at least two) with one NAT gateway and one Elastic IP per AZ, and the Elastic IPs are stack outputs (REQ-ARC-004, NFR-07).
- [ ] AC3 Channel subnets have a default route only to a NAT gateway; their NACL denies outbound to the VPC CIDR and to 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 and the IPv6 equivalents named in REQ-SEC-012, except the VPC resolver (REQ-SEC-012, CR-038, Q-701).
- [ ] AC4 S3 and DynamoDB gateway endpoints exist and are associated with the application and channel route tables.
- [ ] AC5 The KMS key has rotation on, an alias per environment, and no `"Principal": "*"` statement without a condition (REQ-SEC-003, REQ-SEC-011).
- [ ] AC6 The payload bucket uses SSE-KMS with the environment key, blocks public access, denies requests without TLS, has versioning on, and is retained on stack deletion in `staging` and `prod` (REQ-SEC-004, NFR-12, REQ-BLOB-001).
- [ ] AC7 Lifecycle rules: objects tagged `payload` expire after the configured payload days (default 90), `staging` after 1 day, `archive` after the configured archive days; a config without archive days fails synth; noncurrent versions expire after the configured window (REQ-BLOB-003, Q-073, Q-703).
- [ ] AC8 Every resource carries the `spur:env` and `spur:component` tags (NFR-10).
- [ ] AC9 An invalid environment config (bad CIDR, one AZ, missing retention) fails synth with a message naming the field (REQ-CON-003).
- [ ] AC10 No file under `infra/` builds a tracking key; the existing REQ-TRK-001 key-boundary test passes with `infra/` present (REQ-TRK-001).
- [ ] AC11 No EC2 instance or container task is defined in the application or channel subnets (Q-701 point 3).
- [ ] AC12 Section 18 minimum "synth and deploy to test account": synth is AC1; `infra/cdk/README.md` gives the exact bootstrap and deploy commands for the `test` account, and running them is a G6 checklist step for a human with credentials (Q-690).

## Test plan
- Vitest with `aws-cdk-lib/assertions` (`Template.fromStack`, `hasResourceProperties`, `resourceCountIs`) per stack and per environment.
- A synth smoke test of the whole app for the three environments.
- Config schema unit tests with invalid cases.

## Out of scope
- Aurora, RDS Proxy, DynamoDB, OpenSearch and Secrets Manager (WP-601b); Lambda functions, queues and the API (WP-602, WP-602b, WP-602c); web, domains, WAF and Cognito (WP-603, WP-603b); alarms (WP-605); deploy workflows (WP-606).
- Deploying anything or running `cdk deploy`/`cdk bootstrap` against an account (Q-690).
- Per-tenant retention (WP-311). Any frozen contract change: write a CR and stop.

## Size
About 1,000 to 1,300 changed lines with tests (lockfile not counted).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
