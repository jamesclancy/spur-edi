# WP-603: CDK web via OpenNext, domains, CloudFront and WAF
Phase: P6 · Packages: infra/cdk, apps/web (`package.json` build script, `open-next.config.ts`, a secrets loader in `src/server/`, their tests), apps/api (`src/lambda-adapter.ts` origin header check and its test) · Depends on: WP-601, WP-602b, WP-506, WP-534, WP-535
Requirements: REQ-WEB-001, REQ-SEC-004, REQ-SEC-006, REQ-CH-008 (mTLS on a custom domain), REQ-API-010, NFR-07; section 4 (Next.js via OpenNext: CloudFront, Lambda, S3); ADR-008, ADR-009; P6 note 1 (Q-480); R-11; Q-692, Q-694 (decided: CloudFront and WAF with an origin secret; a separate mTLS domain without WAF), Q-695

## Goal
The console and the API are reachable on the environment's domains. `apps/web` builds with the
OpenNext AWS adapter, and an in-repo CDK construct deploys its output as CloudFront, S3 and Lambda
(Q-695). A CloudFront distribution with an AWS WAF web ACL fronts the API's HTTP API (Q-694): a
rate-based rule per inbound path (`/inbound/{tenant}/{channel}`) gives the per-tenant, per-channel
limit of REQ-SEC-006. A separate regional custom domain with mutual TLS serves `http-in` channels
that require client certificates. ACM certificates and Route 53 records come from config. The web
server gets `SPUR_STORAGE_ORIGINS` set to the payload bucket's regional origin so the console's CSP
allows presigned transfers (P6 note 1). Proven by synth, assertion tests and a local OpenNext build.

## Inputs
- `apps/web` (Next.js 16, `src/server/env.ts`: `SPUR_API_URL`, `SPUR_STORAGE_ORIGINS`, `OIDC_*`, `SESSION_SECRET`, `APP_URL`), WP-534 and WP-535 (same-origin GraphQL, CSP `connect-src`), Q-480.
- WP-602b (HTTP API, `api` and `inbound-http`); WP-601 (bucket, KMS, config).
- Q-692 point 3 (web secrets through the Parameters and Secrets Lambda Extension), Q-694 (CloudFront plus WAF before the HTTP API; regional mTLS domain), Q-695 (`@opennextjs/aws` plus an in-repo construct).
- `packages/channels/src/http-in/handler.ts` edge context for the verified client certificate.

## Deliverables
1. **Web build**: `apps/web` gains an `open-next.config.ts` and a `build:aws` script that runs the OpenNext AWS build; the license of `@opennextjs/aws` is checked by the gate and the dependency is recorded in ADR-011 (Q-695).
2. **Construct** `infra/cdk/src/constructs/next-site.ts`: assets bucket (private, KMS or S3-managed encryption, origin access control), server function (`nodejs24.x`, arm64), image optimisation function if the build emits one, cache behaviours for static assets and the server, response headers left to the app (WP-534 sets them).
3. **Web secrets**: a loader in `apps/web/src/server/` that, under `aws`, reads `OIDC_CLIENT_SECRET` and `SESSION_SECRET` from Secrets Manager through the Parameters and Secrets Lambda Extension's local HTTP endpoint (no SDK import), and otherwise reads the environment as today; the secrets are created by CDK (`spur/<env>/web/*`, KMS-encrypted) and only the server function may read them (Q-692).
4. **Web environment**: `SPUR_API_URL` (the API domain), `SPUR_STORAGE_ORIGINS` = the payload bucket's regional virtual-hosted origin (P6 note 1), `APP_URL`; OIDC issuer and client id come from WP-603b.
5. **API edge**: a CloudFront distribution for the API domain with the HTTP API as origin, a secret origin header that the HTTP API (or the functions) require, caching off, all methods allowed, and a WAF web ACL (scope CLOUDFRONT) with a rate-based rule aggregated on the URI path for `/inbound/*`, a general rate rule, and the AWS managed common rule set; limits from config (REQ-SEC-006, Q-694).
6. **mTLS domain**: a regional custom domain on the HTTP API with mutual TLS (truststore object in a private bucket, from config), mapped to `inbound-http` only; the verified client certificate subject is passed to the `http-in` handler as its edge context (REQ-CH-008).
7. **Domains**: ACM certificates (CloudFront ones in `us-east-1`) and Route 53 alias records for the console and API domains, from config; synth with a placeholder hosted zone id, no lookups.

## Acceptance criteria
- [ ] AC1 `pnpm --filter @spur/web build:aws` produces the OpenNext output offline, and a test checks the expected folders exist (Q-695).
- [ ] AC2 The console distribution serves static assets from a private bucket through origin access control and dynamic routes from the server function on `nodejs24.x` arm64 (ADR-009).
- [ ] AC3 The server function's environment sets `SPUR_STORAGE_ORIGINS` to the payload bucket's regional origin, and the console's CSP built from it allows that origin in `connect-src` (P6 note 1, Q-480, WP-534).
- [ ] AC4 No function environment holds `OIDC_CLIENT_SECRET` or `SESSION_SECRET` values; the server function may read only the `spur/<env>/web/*` secrets; unit test: the loader reads both through the extension endpoint under `aws` and from the environment otherwise, and never logs them (Q-692, REQ-SEC-003).
- [ ] AC5 The API distribution has a WAF web ACL with a rate-based rule aggregated on the URI path scoped to `/inbound/`, a general rate rule and the managed common rule set, with limits from config (REQ-SEC-006, Q-694).
- [ ] AC6 Requests that bypass CloudFront are refused: the origin header is required, and a unit test of the Lambda adapter refuses a request without it under `aws` (Q-694).
- [ ] AC7 The mTLS custom domain uses mutual TLS with the configured truststore and routes only `POST /inbound/{tenant}/{channel}`; unit test: the verified client certificate identity reaches the `http-in` handler's edge context (REQ-CH-008).
- [ ] AC8 Every viewer-facing endpoint requires TLS 1.2 or later (REQ-SEC-004).
- [ ] AC9 No `Resource: "*"` beyond the WP-602 allow-list (REQ-SEC-011).

## Test plan
- Assertion tests for the web and edge stacks; `apps/web` unit tests for the secrets loader; `apps/api` unit test for the origin header check; an OpenNext build test in the web package's build lane.

## Out of scope
- The Cognito user pool and the OIDC values (WP-603b). Per-tenant WAF configuration in the console. Changing CSP rules beyond reading `SPUR_STORAGE_ORIGINS`.
- Deploying or issuing real certificates (Q-690).

## Size
About 1,000 to 1,400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
