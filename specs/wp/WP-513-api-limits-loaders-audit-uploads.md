# WP-513: API limits, loaders, trusted documents, audit writer and upload staging
Phase: P5 · Packages: packages/graphql, apps/api, packages/db (audit write repository only) · Depends on: WP-501
Requirements: REQ-API-005, REQ-API-007 (depth and cost rule only; loaders moved to WP-517), REQ-API-008, REQ-SEC-001, REQ-SEC-008, REQ-CON-008 (REQ-API-006 moved to WP-517)

## Goal
The API server from WP-501 gets the shared pieces every resolver package (WP-502 to WP-505) builds on. Every operation is checked against a depth limit and a cost limit before it runs. `ctx.audit.record` writes one redacted `audit_event` in the mutation's tenant transaction, and `ctx.log` gives resolvers a structured logger. `createUpload` mints presigned PUT URLs under the Q-073 staging layout, and a shared `resolveUploadKey` keeps every later mutation inside the caller's tenant and upload purpose. This package was split out of WP-501 after PR #32 (WP-501 AC6, AC7, AC8, AC10 and AC11); the criterion numbers below are the WP-501 ones.

Split on 2026-12-21 after PR #54, per this package's Size rule: the area sources and loaders (AC7) and trusted documents (AC8) moved to WP-517, with their deliverables and the `@graphql-yoga/plugin-persisted-operations` dependency. Criterion numbers are kept; the moved ones are marked. The uploads area of the sources seam stays here.

## Inputs
- Section 13 (REQ-API-005, REQ-API-007, REQ-API-008), section 15 (REQ-SEC-001, REQ-SEC-008), section 6 (REQ-CON-008), section 7 (`audit_event`, object storage layout).
- WP-501: `SpurContext`, the identity area of `sources`, `createMockSources(world)`, user and tenant loaders, scope-auth, error masking, `server.ts`, `local.ts`, `lambda.ts`, the per-operation log line.
- WP-008: the mock world and schema modules; `createUpload` stub.
- WP-005: `audit_event` table, `withTenant`. WP-003: `BlobStore.presignPut`, `Clock`.
- ADR-011 (Yoga 5, Pothos, Powertools).
- Decided questions this package follows: Q-069 point 3 (in-house depth and cost rule, no `graphql-depth-limit`), Q-073 (upload staging keys), Q-075 point 3 (cost model and limit). Q-069 point 2 (persisted operations) now belongs to WP-517.
- Open: Q-138 (how `resolveUploadKey` reports a rejected key; take its conservative reading). Q-179 (cost of a `first` from a variable) and Q-180 (where the upload filename lives), raised in PR #54. Q-193 (decided after PR #54: plain lists multiply cost by 10, not 50; WP-517 changes the rule built here).

## Deliverables
- **Limits** (REQ-API-007, Q-069, Q-075 point 3): an in-house validation rule in `packages/graphql` with depth limit 10 and a cost limit per operation. Each field costs 1. A list or connection field multiplies its subtree by `first` (default 50), or by 50 for plain lists. The limit is 10,000 per operation, configurable by environment variable. Breaches are rejected before execution. `apps/api/src/server.ts` installs the rule.
- **Uploads area of the sources seam** (`packages/graphql/src/sources/`): the uploads sub-interface with the staging methods below, implemented by `createMockSources(world)`.
- **Moved to WP-517:** sub-interfaces and mock sources for the other areas, the per-request loaders for the remaining relations with the resolvers moved onto them (REQ-API-007), and trusted documents (REQ-API-006).
- **Audit writer** (REQ-API-008, REQ-SEC-008): `ctx.audit.record({ action, entityType, entityId, before, after })` writes `audit_event` in the mutation's tenant transaction, with `actor_id` from the principal and `at` from the `Clock`. Values under secret-named keys, and every value of `setChannelSecret`, are redacted before writing. The write side lives in a repository in `packages/db/src/repositories/` (the read side is WP-505). The mock context records audit events in memory, so `pnpm api:mock` keeps working. Later packages call it from every mutation.
- **Logger on the context** (REQ-CON-008): `ctx.log`, a structured logger carrying `tenantId` and the operation name. It never logs variables, payloads, tokens or secrets.
- **Uploads** (REQ-API-005, Q-073): `createUpload(purpose, filename)` returns a presigned PUT URL valid for 300 seconds, for a key `t/<tenantId>/uploads/<purpose>/<uploadId>`. The filename is kept only as metadata, never in the key. A shared `resolveUploadKey(ctx, key, purpose)` rejects keys outside the caller's tenant and purpose prefix (Q-138); each later mutation that takes an `uploadKey` calls it.
- **Dependencies:** none new. `graphql-depth-limit` is not allowed. `@graphql-yoga/plugin-persisted-operations` moved to WP-517.

## Acceptance criteria
- [ ] AC6 A query nested 11 levels deep is rejected before execution. A query whose computed cost exceeds the configured limit is rejected before execution. Both fail with a GraphQL error and run no resolver (REQ-API-007).
- AC7 Moved to WP-517.
- AC8 Moved to WP-517.
- [ ] AC10 `ctx.audit.record` writes one `audit_event` row in the tenant's transaction, with actor and clock time. A `before` or `after` value holding a secret-named key is stored redacted. The row is invisible to another tenant (REQ-API-008, REQ-SEC-008, REQ-SEC-001).
- [ ] AC11 `createUpload` returns a URL valid for 300 seconds and a key under the caller's tenant staging prefix. `resolveUploadKey` rejects a key of another tenant or another purpose (REQ-API-005, REQ-SEC-001).

## Test plan
- Unit tests in `packages/graphql/test/` for the depth and cost rule, with a spy resolver proving nothing ran (AC6), and for `ctx.log` redaction (REQ-CON-008).
- Server tests in `apps/api/test/` for the limits through Yoga (AC6), and for `createUpload` and `resolveUploadKey` with memory adapters and a fixed `Clock` (AC11).
- Integration tests in `apps/api/test/` or `packages/db/test/` with Testcontainers Postgres (WP-005 migrations and seed) for the audit writer, redaction and the cross-tenant check (AC10).
- `pnpm api:mock` smoke (WP-008 AC6 and WP-501 AC13) stays green.
- Test names carry ids, for example `REQ-API-007 a query nested 11 levels is rejected before execution`.

## Out of scope
- Everything moved to WP-517: `Sources` sub-interfaces and mock sources for areas other than identity and uploads, loaders for relations other than user and tenant, trusted documents and `SPUR_PERSISTED_DOCUMENTS`.
- Everything WP-501 delivers: authentication, tenant resolution, scope-auth, error mapping, entry points and the inbound route.
- Real resolvers and Postgres sources for config, grammars, mappings, monitoring and admin areas, and calls to `ctx.audit` or `resolveUploadKey` from their mutations (WP-502 to WP-505). Copying staged uploads to their final keys (WP-503, WP-504).
- The audit read side and `auditEvents` (WP-505).
- The S3 lifecycle rule for staging objects (P6).
- Any edit to `apps/api/schema.graphql`, `packages/ports/src` or `packages/db/schema`. If one is needed, write a CR and stop.

## Size
This package delivers the limits, the audit writer, the logger and upload staging. It was split after PR #54: the area sources, loaders and trusted documents are WP-517.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
