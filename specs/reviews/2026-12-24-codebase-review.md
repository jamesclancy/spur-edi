# Codebase review, 2026-12-24: security, correctness, performance

Reviewed at: `origin/main` e0dbe43 · Re-checked at: `origin/main` 5a695b3 (2026-12-24) · Status: proposals only

This review proposes changes. It changes no product code and no frozen contract, and it writes no work packages. Three draft change requests go with it: CR-038, CR-039 and CR-040, all `Status: draft`.

Between e0dbe43 and 5a695b3 nothing under `packages/*/src` or `apps/*/src` changed (only tests, tools, docker files and specs), so every file and line below was opened again at 5a695b3 and still holds. Corrections made during the re-check are marked "Re-check" in the finding.

Categories:
- (a) a plain bug fix that a work package can do without a spec change
- (b) needs a spec change
- (c) needs a frozen-contract change

## Summary

| Id | Area | Finding | Severity | Confidence | Category | Proposed action |
| --- | --- | --- | --- | --- | --- | --- |
| R-01 | Security | Outbound channels and `testChannel` connect to any address a tenant configures (SSRF) | High | High | (b) | Draft CR-038 |
| R-02 | Security | `inviteUser` binds a membership to an unverified `email` claim; Cognito access tokens carry none | High | Medium | (b), option with (c) | Draft CR-039 |
| R-03 | Performance | Every `ConfigSnapshots.current` call deep-copies the tenant's whole config | Medium | High | (a) | Work package |
| R-04 | Performance, correctness | Merge batches have no size limit; the flush holds everything in memory and allocates counters one by one | Medium | High | (b) and (c) | Draft CR-040 |
| R-05 | Performance | The API key check runs `scryptSync` on the event loop per request, before the revoked check | Medium | High | (a) | Work package |
| R-06 | Security | The console sends no security headers; `/api/graphql` checks neither `Origin` nor content type | Medium | High | (a) | Work package |
| R-07 | Security | `Artifact.tree` (document content view) is not audited | Low | High | (a) | Work package, or a spec note that only downloads are audited |
| R-08 | Security | Nothing makes the production database connection use TLS | Low | High | (a) | Work package |
| R-09 | Security | `http-out` accepts `http://` URLs with credentials | Medium | High | (b) | Folded into CR-038 |
| R-10 | Correctness | A generated 999 has no ST03 | Low | Medium | (a) | Check the tenant's 999 grammar first, then a work package |
| R-11 | Correctness | The `http-in` 50 MB default body cap exceeds what the Lambda entry can receive; the HMAC covers only timestamp and body | Low | Medium | (a), part (b) | Decide in WP-602 |
| R-12 | Performance | `http-out` small items: uncapped token response, token cache never evicts, POST repeated after a reset | Low | High | (a) | Work package |
| R-13 | Correctness | The TA1 is written by string join with values read from the partner's ISA | Low | Medium | (a) | Work package |
| R-14 | Security | Five moderate advisories, all in development-only dependencies | Low | High | (a) | Renovate |

14 findings: 2 high, 5 medium, 7 low. None was dropped in the re-check.

## Findings

### R-01: Outbound channels and `testChannel` connect to any address a tenant configures

Severity: High · Confidence: High · Category: (b) · Action: CR-038

**What is wrong.** No code checks where an outbound connection goes. A tenant user with the developer role can point a channel at an internal address (the cloud metadata service, another tenant's resources inside the VPC, the database, `localhost`) and have the product connect to it. The deployment is multi-tenant (ADR-006), so one tenant's configuration reaches the network position that all tenants share.

**Evidence.**
- `packages/channels/src/http-out/settings.ts:7-10`: `url` and `authUrl` accept any `http` or `https` URL. The only refinement refuses credentials inside the URL.
- `packages/channels/src/http-out/adapter.ts:301`: the delivery request goes to `settings.url` as configured.
- `packages/channels/src/http-out/adapter.ts:338` and `:256-272`: with `storeResponse` on, up to 50 MB of the response body (`MAX_RESPONSE_BYTES`, `:32`) is stored as an inbound artifact, which the tenant can then download. The request is readable, not blind.
- `packages/channels/src/http-out/adapter.ts:396-434` (`test`): sends a `HEAD`, `OPTIONS` or token request. It runs inside the API process through `apps/api/src/sources/channels.ts:219-229`, and `testChannel` needs only the developer role (`packages/graphql/src/schema/channels.ts:133-134`).
- The same holds for `host` and `port` of `sftp`, `ftp`, `ftps`, `smtp`, `imap` and `pop3`. Their connection test answers "connected", "refused" or "timed out", which is a port scan of the internal network.
- A search for a destination check (`loopback`, `link-local`, `169.254`, private ranges, an allowlist) in `packages/channels/src`, `apps/api/src`, `packages/adapters-aws/src` and `infra` finds none. `SPUR_EGRESS_ADDRESSES` (`apps/api/src/config.ts:19`) only reports the product's own egress addresses to the tenant.

**Impact.** Reading instance or task credentials from the metadata service, reaching internal services that trust the VPC, and mapping the internal network. In the API process the test runs with the API's own network position and role.

**Proposed fix.** A destination policy applied to the resolved address at connect time (not to the configured name, so DNS rebinding does not pass): refuse loopback, link-local, private, unique-local and other special-purpose ranges (RFC 6890) in production, and allow them in development so the local twins keep working. The spec does not state this rule today, so it needs a spec change: see CR-038.

### R-02: `inviteUser` binds a membership to an unverified `email` claim

Severity: High · Confidence: Medium · Category: (b), with one option that is (c) · Action: CR-039

**What is wrong.** Two faults in the same path.
1. The `email` claim is trusted without `email_verified`, stored once at first sign-in and never refreshed. `inviteUser` then gives a tenant membership to the single user whose stored email matches. With an identity provider that lets a user sign up with an address they have not proved, an attacker who signs in first with a victim's address receives the victim's invite.
2. With Cognito (ADR-010) the API receives access tokens, which carry no `email` or `name`. Every user is then stored with a blank email, and `inviteUser` never matches anyone.

**Evidence.**
- `packages/adapters-local/src/token-oidc.ts:43-50`: the claims schema reads `email` and `name`; there is no `email_verified`.
- `apps/api/src/auth.ts:154-160`: the email is stored as given, or as `''` when the token has none.
- `packages/db/migrations/0002_identity_functions.sql:80-91` (`spur_app_user_ensure`): `ON CONFLICT (oidc_subject) DO NOTHING`, so the stored email never changes after the first sign-in.
- `packages/graphql/src/schema/admin.ts:406-440`: `inviteUser` looks up user ids by email and adds the membership when exactly one matches (Q-072, Q-213).
- Confidence is medium because point 2 rests on Cognito's documented token contents, not on a test against Cognito, and point 1 depends on the identity provider's sign-up rules.

**Impact.** Point 1: a tenant admin can grant a role, up to admin, to the wrong person. Point 2: nobody can be invited in the AWS deployment.

**Proposed fix.** Take the email from the userinfo endpoint or the ID token, store it only when the provider says it is verified, refresh it on sign-in, and match verified addresses only. Section 15 says nothing about where the email comes from or about verification, so it needs a spec change: see CR-039. `VerifiedIdentity` is declared in `packages/adapters-local`, not in the frozen ports, so the recommended option changes no frozen contract.

### R-03: Every `ConfigSnapshots.current` call deep-copies the tenant's whole config

Severity: Medium · Confidence: High · Category: (a) · Action: work package

**What is wrong.** `current` returns `structuredClone` of the cached snapshot on every call, so the cost of each call grows with the size of the tenant's config, not with what the caller needs.

**Evidence.**
- `packages/config-compiler/src/snapshots.ts:86-96`: both return paths clone.
- Callers on the hot path: every stage job (`packages/engine/src/handler.ts:176` through `loadConfig` at `:208-211`), every received file (`packages/engine/src/receive/sink.ts:68`), every `http-in` request before authentication (`packages/channels/src/http-in/handler.ts:155`), `http-out` with `storeResponse` (`packages/channels/src/http-out/adapter.ts:248`), and runs, dry runs, ingest and resend. A single-document file copies the config at least three times.
- Re-check: the engine reaches `current` through `createSnapshotLoader` (`packages/config-compiler/src/loader.ts:24-52`). The stage handler builds it with no TTL (`packages/engine/src/handler.ts:74`), so each `load` is one pointer read and one clone. With a TTL the loader clones on its own as well (`loader.ts:45-47`).
- Measured by the first reviewer on a loaded machine with a synthetic config: 0.5 MB 51 ms per clone, 5.5 MB 1,064 ms, 22.7 MB 1,308 ms. The benchmark script was lost with the reviewer's worktree and was not run again; treat the figures as order of magnitude.

**Impact.** CPU and garbage on every job, and on every unauthenticated `http-in` request, which makes a large tenant's endpoint cheap to load.

**Proposed fix.** Cache one deep-frozen snapshot per tenant and version, return it without copying, and give the worker's loader a pointer TTL of a few seconds. The port comment (`packages/ports/src/config.ts:163-166`) does not promise a copy; only the implementation comments do (`snapshots.ts:84`, `loader.ts:15`), so no port change is needed. The work package must find callers that change the returned object.

### R-04: Merge batches have no size limit

Severity: Medium · Confidence: High · Category: (b) and (c) · Action: CR-040

**What is wrong.** A merge batch can grow without bound for up to 24 hours, and the flush job reads all of it into memory and then makes one counter call per document.

**Evidence.**
- `packages/engine/src/flush/stage.ts:221-244` lists every member; `:258-273` reads every member record into one array; `:311-314` builds one content entry per record.
- `packages/engine/src/flush/stage.ts:338-340` and `:349-352` await one `allocateCounter` per document. Each call is three round trips: a read, an update and a conditional put (`packages/tracking/src/store.ts:942-977`).
- `packages/engine/src/flush/stage.ts:332` and `packages/engine/src/envelope/merge.ts:174` copy an array per item (`[...(map.get(k) ?? []), item]`), which is quadratic in the group size.
- Nothing checks the merged file against the 50 MB cap (NFR-06; no `FILE_TOO_LARGE` in `packages/engine/src/flush` or `packages/engine/src/envelope`). The merge policy has only `windowSeconds` (`packages/domain/src/config/route.ts:11-21`).
- A flush that runs out of time or memory leaves the batch `flushing` (`stage.ts:106`, `:125`), and every retry reads the same members and fails the same way.

**Impact.** One busy route can produce a batch that can never be flushed: its documents are never sent, and the job retries until it reaches the dead-letter queue. Before that point, flush time grows with three round trips per document.

**Proposed fix.** A per-batch cap in documents and bytes that closes the batch and opens the next one (a section 8 change), and a range allocation call on `TrackingStore` (a frozen port change). See CR-040. The quadratic copies are a plain fix that the same work package can carry.

### R-05: The API key check runs `scryptSync` on the event loop

Severity: Medium · Confidence: High · Category: (a) · Action: work package

**What is wrong.** Each API key request runs a synchronous scrypt (N = 16,384, r = 8) on the event loop, and does so before it looks at `revokedAt`.

**Evidence.**
- `packages/db/src/api-key.ts:4-7` and `:26-35`: `scryptSync` in `verifyApiKey`.
- `apps/api/src/auth.ts:122`: `row === null || !verifyApiKey(raw, row.keyHash) || row.revokedAt !== null`, so a revoked key still costs a full hash.
- Measured by the first reviewer: 126 ms per call. Re-check: 165 ms per call, on a machine under heavy load. Either way, the local API server handles under ten key-authenticated requests per second per process, and every other request waits behind them.

**Impact.** Low throughput for automation, and a cheap way to stall the API: anyone who holds a key id, including a revoked one, can occupy the event loop.

**Proposed fix.** Check `revokedAt` first. Keys are 32 random bytes (REQ-SEC-005), so a slow hash adds nothing: use HMAC-SHA-256 or a salted SHA-256 for new keys and keep verifying old `scrypt$` hashes, or use async scrypt with a short cache of verified keys. `api_key.key_hash` is a text column whose value already names its scheme, so the frozen db schema does not change. REQ-SEC-005 says "salted hashes" and stays true.

### R-06: The console sends no security headers

Severity: Medium · Confidence: High · Category: (a) · Action: work package

**What is wrong.** The web app sets no Content-Security-Policy, no `frame-ancestors` or `X-Frame-Options`, no HSTS and no `X-Content-Type-Options`. Its GraphQL route accepts any JSON POST without looking at `Origin` or `Content-Type`.

**Evidence.**
- `apps/web/next.config.ts`: only `poweredByHeader: false` and `reactStrictMode`.
- `apps/web/src/proxy.ts:13-49`: sets cookies only.
- `apps/web/src/app/api/graphql/route.ts:27-31`: checks the session, then parses the body.
- The session cookie is `SameSite=Lax` (`apps/web/src/server/session.ts:25`), so a cross-site POST does not carry it. The missing `Origin` check is defence in depth.

**Impact.** The real exposure is clickjacking: the admin console can be framed by another site, and its buttons include discard, resend, publish and role changes.

**Proposed fix.** Add the headers in `next.config.ts` or `proxy.ts` (CSP with `frame-ancestors 'none'`, HSTS outside localhost, `nosniff`, a referrer policy), and have the GraphQL route refuse a request whose `Origin` is not the app's own or whose content type is not JSON.

### R-07: `Artifact.tree` is not audited

Severity: Low · Confidence: High · Category: (a) · Action: work package, or a spec note

**What is wrong.** `downloadUrl` records an audit entry; `tree`, which returns the same document's content as JSON, does not.

**Evidence.** `packages/graphql/src/schema/runs.ts:137-152` (audited) against `:154-161` (not audited). REQ-SEC-008 lists "payload downloads".

**Impact.** An operator can read document content, which may hold personal data (REQ-SEC-009), without a trace.

**Proposed fix.** Record an `artifact.view` entry from the `tree` resolver, once per artifact per request. If the spec owner reads REQ-SEC-008 as downloads only, a one-line note in section 15 closes the finding instead.

### R-08: Nothing makes the production database connection use TLS

Severity: Low · Confidence: High · Category: (a) · Action: work package

**What is wrong.** TLS is on only when the caller passes `ssl: true`, and the API never does.

**Evidence.** `packages/db/src/client.ts:60-66`; `apps/api/src/wiring.ts:58-61` passes only `connectionString` and `applicationName`. A search for `sslmode` in `apps/*/src`, `packages/db/src` and `infra` finds nothing, so TLS depends on whoever writes the URL.

**Impact.** A deployment whose URL lacks `sslmode` talks to the database in clear text, against REQ-SEC-004 ("TLS 1.2 or later on every connection").

**Proposed fix.** Under the `aws` runtime, pass `ssl: true` (certificate verified) and refuse to start when the URL turns TLS off. Keep the local default as it is.

### R-09: `http-out` accepts `http://` URLs with credentials

Severity: Medium · Confidence: High · Category: (b) · Action: folded into CR-038

**What is wrong.** The same schema as R-01 (`packages/channels/src/http-out/settings.ts:7`) accepts `http://` for `url` and `authUrl`, so basic credentials, bearer tokens and OAuth client secrets can travel in clear text.

**Impact.** Against REQ-SEC-004. A partner's credentials leak to anyone on the path.

**Proposed fix.** Require `https` in production for `url` and `authUrl`, with the same development exception as the destination policy. The rule belongs with the destination policy, so CR-038 carries it, together with the cleartext choices of the other channel types.

### R-10: A generated 999 has no ST03

Severity: Low · Confidence: Medium · Category: (a) · Action: check the grammar first

**What is wrong.** The acknowledgement writer builds `ST` with two elements for both 997 and 999. A 999 names its implementation convention in ST03.

**Evidence.** `packages/engine/src/acks/x12.ts:223` (`node('ST', type, '0001')`). A search for `ST03` in `packages/engine/src`, `packages/edi-core/src` and `packages/domain/src` finds nothing.

**Impact.** A strict partner may reject the 999. Confidence is medium because the 999's records come from the tenant's grammar (Q-276), which was not checked for an ST03 field or a default.

**Proposed fix.** Check the tenant 999 grammar. If it declares ST03, write the convention reference there for 999 only, with a golden file.

### R-11: The `http-in` default body cap exceeds what the Lambda entry can receive

Severity: Low · Confidence: Medium · Category: (a), part (b) · Action: decide in WP-602

**What is wrong.**
1. `maxBodyBytes` defaults to 50 MB, and 50 MB is also its maximum (`packages/channels/src/http-in/settings.ts:7`, `:32-37`). The Lambda entry receives the whole body inside the event (`apps/api/src/lambda-adapter.ts:23-40`), and the documented API Gateway and Lambda payload quotas are far below 50 MB. In AWS a large post is refused by the platform before the handler can answer `FILE_TOO_LARGE`.
2. The HMAC covers `<timestamp>.<body>` only (`packages/channels/src/http-in/auth.ts:24-29`, Q-052), not the path or the channel. A signed request can be replayed to another channel that shares the key, within the 300-second window.

**Impact.** Point 1: partners see a platform error with no Spur error code, and NFR-06 cannot hold on this channel type in AWS. Point 2 needs a shared key, so it is small.

**Proposed fix.** Point 1: WP-602 decides the edge (a lower documented cap for `http-in` in AWS, or an upload path that does not pass through the event). The settings default then follows. Point 2 changes the Q-052 signature format, which is a spec change; raise it only if shared keys are expected.

### R-12: `http-out` small items

Severity: Low · Confidence: High · Category: (a) · Action: work package

- `packages/channels/src/http-out/adapter.ts:195`: the token response is read with `body.json()` and no size cap; the delivery response is capped (`readCapped`, `:104-116`).
- `:145`: the token cache is a `Map` that never evicts. Entries are replaced by key, so it grows with the number of distinct endpoints, clients and scopes over the life of the process.
- `:54-62` and `:316-330`: a request that fails with `ECONNRESET`, `EPIPE` or `UND_ERR_SOCKET` is sent again. The remote may have received and processed the first POST, so the partner can get the file twice.

**Proposed fix.** Cap the token response at a few kilobytes. Bound the cache and drop expired entries. Retry only errors that prove the request was not sent (`ECONNREFUSED`, `EAI_AGAIN`, connect timeout), or make the retry of the others a channel setting that is off by default.

### R-13: The TA1 is written by string join with values read from the partner's ISA

Severity: Low · Confidence: Medium · Category: (a) · Action: work package

**What is wrong.** `writeTa1` joins the TA1 values with our outbound element separator and appends our segment terminator, without checking the values. Three of them (ISA13, ISA09, ISA10) are copied from the inbound ISA.

**Evidence.** `packages/engine/src/envelope/write.ts:81-84`, with values from `packages/engine/src/acks/x12.ts:287`. The comment at `write.ts:81` says no separator can be in them.

**Re-check.** That comment holds only in part. `readIsa` (`packages/edi-core/src/codecs/x12/isa.ts:72-124`) reads the ISA by fixed widths and refuses a field that holds the inbound element separator or a non-ASCII byte. It does not refuse the inbound segment terminator inside a field, and the TA1 is written with our outbound separators, which may differ from the partner's. An inbound ISA13 that holds our element separator or segment terminator would produce a broken TA1. Whether a later step refuses a non-numeric ISA13 before a TA1 is generated was not traced.

**Impact.** A malformed acknowledgement to the partner who sent the bad ISA. No effect on other partners.

**Proposed fix.** Write the TA1 through the X12 writer, or check that each copied value matches its ISA format (digits only for ISA09, ISA10 and ISA13) and write the "invalid" TA1 code otherwise.

### R-14: Five moderate advisories in development-only dependencies

Severity: Low · Confidence: High · Category: (a) · Action: Renovate

Re-check: `pnpm audit` at 5a695b3 reports 5 moderate, 0 high, 0 critical: `esbuild` under `drizzle-kit`, `ajv` and `semver` under `@microsoft/api-extractor`, and `minimatch` (two) under `@graphql-codegen/cli`. The first reviewer's `pnpm audit --prod` reported none. None of these runs in production. Let Renovate take the fixes as the parents release them.

## What held up

- All 34 GraphQL mutations carry role scopes that match the section 15 matrix.
- Row-level security is enabled and forced on every tenant table.
- Every search request passes through the tenant-scoping function.
- SFTP host keys are pinned; FTPS and mail verify certificates; there is no `rejectUnauthorized: false` anywhere.
- Filenames, archive keys and blob keys refuse path traversal.
- XML refuses DTDs; XML and JSON bound depth and node count.
- Logs carry codes and ids, not payload text.
- No wall-clock use outside the clock adapters.

These are the first reviewer's results. The re-check did not repeat them.

## Not reviewed in depth

- The EDI tokenizers and writers, beyond their limits.
- The tracking store, beyond counters.
- The console's client components.
- The CLI.
- The holdout runner. No holdout scenario was opened.

## Sources consulted

- This repository only, at e0dbe43 and 5a695b3.
- OWASP guidance on server-side request forgery; CWE-918, CWE-1021, CWE-319, CWE-778.
- RFC 6749 (OAuth 2.0), RFC 6890 (special-purpose address registries), OpenID Connect Core section 5.1 (standard claims).
- Node.js documentation (`crypto`, `structuredClone`).
- Amazon Cognito documentation on token claims; AWS Lambda and API Gateway payload quotas.
- `pnpm audit` output.

No third-party EDI translator source and no holdout scenario was opened.
