# WP-602b: CDK API and `inbound-http` behind API Gateway
Phase: P6 · Packages: infra/cdk, apps/api (`src/lambda.ts`, a new `src/inbound-lambda.ts`, `src/lambda-adapter.ts` and their tests) · Depends on: WP-602, WP-501, WP-405c, WP-531, WP-604b
Requirements: REQ-API-002, REQ-API-010, REQ-ARC-004, REQ-ARC-005, REQ-CH-008, REQ-SEC-004, REQ-SEC-011, REQ-SEC-012, NFR-06, NFR-11; section 4 (API Lambda behind API Gateway HTTP API in the VPC, reaching Aurora through RDS Proxy); R-11 point 1; Q-289, Q-692, Q-693, Q-701

## Goal
The API stack synthesizes an API Gateway HTTP API with two functions: `api` (the Yoga instance, plus
`/healthz` and `/readyz`) and `inbound-http` (`POST /inbound/{tenant}/{channel}`, REQ-API-010), both in
the application subnets, reaching Aurora through RDS Proxy with database credentials read from
Secrets Manager (Q-692). The API has the environment it needs under `aws`: OpenSearch and DynamoDB
for reads, the payload bucket for presigned uploads, the scheduler group for `syncSchedules`
(Q-289), the channel allowed networks (REQ-SEC-012) and the NAT Elastic IPs as
`SPUR_EGRESS_ADDRESSES` (REQ-ARC-004). `inbound-http` enforces the AWS body cap of Q-693.

## Inputs
- WP-601, WP-601b, WP-602 outputs (VPC, application subnets, API security group, proxy endpoint, secrets, table, domain, bucket, queues, scheduler group and role, Elastic IPs).
- `apps/api/src/lambda.ts` and `lambda-adapter.ts` (HTTP API v2 events to Fetch requests), `wiring.ts` (`buildApi`, which under `aws` builds the destination policy, schedule sync and channel clients from WP-604b), the `http-in` Fetch handler (`packages/channels/src/http-in/handler.ts`) that WP-405c mounts locally.
- WP-604b `databaseUrlFromSecret` (Q-692) and `awsAdapterEnvSchema`.
- Q-693: 4 MiB cap under `aws`; 413 with `FILE_TOO_LARGE` when the request reaches the function.

## Deliverables
1. **HTTP API**: routes `ANY /graphql`, `GET /healthz`, `GET /readyz` to `api`; `POST /inbound/{tenant}/{channel}` to `inbound-http`; payload format 2.0; access logs to CloudWatch in JSON without bodies or headers that carry credentials (REQ-CON-008). The default endpoint and custom domains are finished in WP-603 (CloudFront and WAF in front, Q-694); this package exposes the API for that.
2. **`api` function**: in the application subnets with the API security group; environment per `awsAdapterEnvSchema` plus `SPUR_DATABASE_SECRET_ARN` and proxy host (no `SPUR_DATABASE_URL`), `SPUR_ENV`, `SPUR_EGRESS_ADDRESSES` from the Elastic IP outputs, `SPUR_CHANNEL_ALLOWED_NETWORKS` from config, OIDC settings left as parameters filled by WP-603b, `SPUR_PERSISTED_DOCUMENTS` packaged with the bundle; IAM for its table, index, bucket, queue, scheduler (`scheduler:CreateSchedule`/`UpdateSchedule`/`DeleteSchedule` on the poll group, `iam:PassRole` on the scheduler role only), channel secrets (read and write, admins set secrets) and KMS.
3. **`inbound-http` function**: new entry `apps/api/src/inbound-lambda.ts` that wraps the existing `http-in` handler with the API's adapters (same code as the local mount, REQ-ARC-005), refuses a body over the effective cap before reading it (Q-693, `// SPEC-Q-693`), in the application subnets with the API security group (it reads channel settings from the snapshot and secrets for HMAC keys, and needs no database).
4. **Database URL at cold start**: `apps/api/src/lambda.ts` builds the URL from the secret through `databaseUrlFromSecret` before `buildApi`, then calls `connectionConfigFor` as today; the secret is never logged.
5. **Health routes**: `GET /healthz` and `GET /readyz` answered by the `api` function as REQ-API-010 requires (reuse the local server's answers if present; otherwise add them to the Lambda adapter).
6. **Provisioned concurrency** for `api` as a config value (default off), so NFR-11 can be tuned at G6.

## Acceptance criteria
- [ ] AC1 The HTTP API routes `/graphql`, `/healthz` and `/readyz` to `api` and `POST /inbound/{tenant}/{channel}` to `inbound-http` (REQ-API-010).
- [ ] AC2 `api` and `inbound-http` run in the application subnets; `api` reaches RDS Proxy and no function reaches the cluster directly (section 4, Q-701).
- [ ] AC3 No function environment contains `SPUR_DATABASE_URL`, a password, or `NODE_TLS_REJECT_UNAUTHORIZED`; `api` has `SPUR_DATABASE_SECRET_ARN` and may read only that secret among the database secrets (REQ-SEC-003, Q-692, P6 note 3).
- [ ] AC4 `SPUR_EGRESS_ADDRESSES` in the API environment lists exactly the NAT Elastic IPs of the network stack (REQ-ARC-004).
- [ ] AC5 Unit test: the Lambda entry builds the database URL from a fake secret reader, passes it through `connectionConfigFor`, and never writes it to a log line or the environment (Q-692).
- [ ] AC6 Unit test: `inbound-http` answers a request whose `Content-Length` exceeds the effective cap with `413` and `FILE_TOO_LARGE` without calling the receive sink; a body at the cap is received (Q-693, NFR-06, REQ-CH-008).
- [ ] AC7 Unit test: the `inbound-http` entry and the local `http-in` mount call the same handler and produce the same `202` answer with the artifact id for the same request (REQ-ARC-005, REQ-CH-008).
- [ ] AC8 `GET /healthz` and `GET /readyz` answer through the Lambda adapter without a database round trip for `healthz` (REQ-API-010).
- [ ] AC9 The API role may manage schedules only in the poll schedule group and pass only the scheduler role (REQ-SEC-011, Q-289).
- [ ] AC10 No `Resource: "*"` beyond the allow-list helper of WP-602 (REQ-SEC-011).

## Test plan
- Assertion tests for the API stack; `apps/api` unit tests for the Lambda entries with fakes (AC5 to AC8).

## Out of scope
- CloudFront, WAF, custom domains and mTLS (WP-603); Cognito and the OIDC values (WP-603b); the RDS CA bundle (WP-606); S3, Transfer Family and SES inbound (WP-602c).
- Changing the `http-in` settings schema or the HMAC format (Q-693). Deploying (Q-690).

## Size
About 800 to 1,200 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
