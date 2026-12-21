# WP-513: API limits, loaders, trusted documents, audit writer and upload staging
Phase: P5 · Packages: packages/graphql, apps/api, packages/db (audit write repository only) · Depends on: WP-501
Requirements: REQ-API-005, REQ-API-006, REQ-API-007, REQ-API-008, REQ-SEC-001, REQ-SEC-008, REQ-CON-008

## Goal
The API server from WP-501 gets the shared pieces every resolver package (WP-502 to WP-505) builds on. Every operation is checked against a depth limit and a cost limit before it runs. Production accepts only trusted documents. The data-source seam has a sub-interface for every area, the mock world serves all of them, and a per-request DataLoader exists for every id-to-record relation the schema exposes. `ctx.audit.record` writes one redacted `audit_event` in the mutation's tenant transaction, and `ctx.log` gives resolvers a structured logger. `createUpload` mints presigned PUT URLs under the Q-073 staging layout, and a shared `resolveUploadKey` keeps every later mutation inside the caller's tenant and upload purpose. This package was split out of WP-501 after PR #32 (WP-501 AC6, AC7, AC8, AC10 and AC11); the criterion numbers below are the WP-501 ones.

## Inputs
- Section 13 (REQ-API-005 to REQ-API-008), section 15 (REQ-SEC-001, REQ-SEC-008), section 6 (REQ-CON-008), section 7 (`audit_event`, object storage layout).
- WP-501: `SpurContext`, the identity area of `sources`, `createMockSources(world)`, user and tenant loaders, scope-auth, error masking, `server.ts`, `local.ts`, `lambda.ts`, the per-operation log line.
- WP-008: the mock world and schema modules; `createUpload` stub.
- WP-005: `audit_event` table, `withTenant`. WP-003: `BlobStore.presignPut`, `Clock`.
- ADR-011 (Yoga 5, Pothos, Powertools).
- Decided questions this package follows: Q-069 points 2 and 3 (`@graphql-yoga/plugin-persisted-operations`; in-house depth and cost rule, no `graphql-depth-limit`), Q-073 (upload staging keys), Q-075 point 3 (cost model and limit).
- Open: Q-138 (how `resolveUploadKey` reports a rejected key; take its conservative reading).

## Deliverables
- **Limits** (REQ-API-007, Q-069, Q-075 point 3): an in-house validation rule in `packages/graphql` with depth limit 10 and a cost limit per operation. Each field costs 1. A list or connection field multiplies its subtree by `first` (default 50), or by 50 for plain lists. The limit is 10,000 per operation, configurable by environment variable. Breaches are rejected before execution. `apps/api/src/server.ts` installs the rule.
- **Sources for every area** (`packages/graphql/src/sources/`): one sub-interface per area (identity from WP-501, plus partners, channels, routes, rules, grammars, mappings, code lists, counters, artifacts and runs, stats, admin, uploads). Each holds at least the batch `getMany(ids)` methods the loaders below need, and the uploads area holds the staging methods below. `createMockSources(world)` implements every area over the WP-008 mock world. WP-502 to WP-505 add the remaining read and write methods of their own areas and the real implementations.
- **DataLoader** (REQ-API-007): a per-request loader for every remaining id-to-record relation the schema exposes (partner, partner group, channel, route, envelope profile, mapping, mapping version, run), each built on its source's `getMany(ids)`. Resolvers of these relations, and of list relations such as `Partner.groups` and `PartnerGroup.members`, read through the loaders, never one source call per parent row.
- **Trusted documents** (REQ-API-006): with `SPUR_ENV=production` (or the builder's documented equivalent) the server accepts only operations whose hash is in the loaded persisted-document manifests (web and CLI builds), and rejects ad-hoc queries. Development allows ad-hoc queries and GraphiQL. The manifest format matches the GraphQL Codegen client preset `persistedDocuments` output that WP-506 produces; tests use a fixture manifest in that format.
- **Audit writer** (REQ-API-008, REQ-SEC-008): `ctx.audit.record({ action, entityType, entityId, before, after })` writes `audit_event` in the mutation's tenant transaction, with `actor_id` from the principal and `at` from the `Clock`. Values under secret-named keys, and every value of `setChannelSecret`, are redacted before writing. The write side lives in a repository in `packages/db/src/repositories/` (the read side is WP-505). The mock context records audit events in memory, so `pnpm api:mock` keeps working. Later packages call it from every mutation.
- **Logger on the context** (REQ-CON-008): `ctx.log`, a structured logger carrying `tenantId` and the operation name. It never logs variables, payloads, tokens or secrets.
- **Uploads** (REQ-API-005, Q-073): `createUpload(purpose, filename)` returns a presigned PUT URL valid for 300 seconds, for a key `t/<tenantId>/uploads/<purpose>/<uploadId>`. The filename is kept only as metadata, never in the key. A shared `resolveUploadKey(ctx, key, purpose)` rejects keys outside the caller's tenant and purpose prefix (Q-138); each later mutation that takes an `uploadKey` calls it.
- **Allowed new dependency** (Q-069, ADR-011 P5 table): `@graphql-yoga/plugin-persisted-operations`, passing the section 17 license gate. `graphql-depth-limit` is not allowed.

## Acceptance criteria
- [ ] AC6 A query nested 11 levels deep is rejected before execution. A query whose computed cost exceeds the configured limit is rejected before execution. Both fail with a GraphQL error and run no resolver (REQ-API-007).
- [ ] AC7 Resolving `partners(first: 50) { edges { node { groups { members { id } } } } }` calls the partner group source's batch method once per nesting level, not once per partner, as counted by a spy on the source (REQ-API-007).
- [ ] AC8 With production mode on, an operation not in the manifest is rejected and a manifest operation sent by hash runs. In development mode ad-hoc queries run and GraphiQL loads (REQ-API-006).
- [ ] AC10 `ctx.audit.record` writes one `audit_event` row in the tenant's transaction, with actor and clock time. A `before` or `after` value holding a secret-named key is stored redacted. The row is invisible to another tenant (REQ-API-008, REQ-SEC-008, REQ-SEC-001).
- [ ] AC11 `createUpload` returns a URL valid for 300 seconds and a key under the caller's tenant staging prefix. `resolveUploadKey` rejects a key of another tenant or another purpose (REQ-API-005, REQ-SEC-001).

## Test plan
- Unit tests in `packages/graphql/test/` for the depth and cost rule, with a spy resolver proving nothing ran (AC6), and for loader batching against spy sources (AC7).
- Server tests in `apps/api/test/` for trusted documents in both modes with a fixture manifest (AC8), and for `createUpload` and `resolveUploadKey` with memory adapters and a fixed `Clock` (AC11).
- Integration tests in `apps/api/test/` or `packages/db/test/` with Testcontainers Postgres (WP-005 migrations and seed) for the audit writer, redaction and the cross-tenant check (AC10).
- `pnpm api:mock` smoke (WP-008 AC6 and WP-501 AC13) stays green with the new mock sources.
- Test names carry ids, for example `REQ-API-007 a query nested 11 levels is rejected before execution`.

## Out of scope
- Everything WP-501 delivers: authentication, tenant resolution, scope-auth, error mapping, entry points and the inbound route.
- Real resolvers and Postgres sources for config, grammars, mappings, monitoring and admin areas, and calls to `ctx.audit` or `resolveUploadKey` from their mutations (WP-502 to WP-505). Copying staged uploads to their final keys (WP-503, WP-504).
- The audit read side and `auditEvents` (WP-505).
- Generating the persisted-document manifest in the web build (WP-506) or the CLI build.
- The S3 lifecycle rule for staging objects (P6).
- Any edit to `apps/api/schema.graphql`, `packages/ports/src` or `packages/db/schema`. If one is needed, write a CR and stop.

## Size
The new area sub-interfaces carry only the batch methods the loaders need, so the mock sources stay small. If the diff will clearly exceed about 1,500 changed lines, finish AC6, AC10 and AC11 first, since WP-502 to WP-505 need them, then stop and report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
