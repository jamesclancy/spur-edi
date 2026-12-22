# WP-522: Config bundle resolvers: export, preview and apply
Phase: P5 · Packages: packages/graphql (admin area, bundle resolvers), packages/db (repositories), apps/api (source wiring) · Depends on: WP-505, WP-501, WP-513, WP-517, WP-518, WP-012
Requirements: REQ-API-008, REQ-API-009, REQ-SEC-001, REQ-SEC-003, REQ-DB-006, REQ-BLOB-001; section 3 "Config bundle"; section 7 `config_bundle` and `bundles/` prefix; section 15 role matrix

Split from WP-505 on 2026-12-22, as WP-505's Size clause provides. WP-505 (PR #72) delivered members, API keys, audit and counters; this package delivers the config bundles that WP-505 planned as AC6 to AC9, plus the upload-key half of its AC11.

## Goal
Admins promote configuration between tenants through the real API. They export a config bundle, a versioned and deterministic archive of the tenant's configuration, grammars and mappings with secrets excluded. They upload a bundle, preview the exact diff, and apply it. Applying refuses if the diff has changed since it was previewed.

## Inputs
- Section 3 (config bundle), section 7 (`config_bundle`, object layout `t/<tenantId>/bundles/<bundleId>.zip`), section 13 (`configBundles`, `exportConfig`, `previewConfigImport`, `applyConfigImport`, `ConfigDiff`, `Run`), section 15.
- WP-505: the admin resolver area, its repositories and source wiring, which this package extends. WP-501: context and roles. WP-513: `ctx.audit`, `resolveUploadKey`. WP-517: `sources` sub-interfaces. WP-518: staged upload metadata. WP-012: `publishTenantConfig` (after an applied import).
- Decided: Q-073 (upload staging), Q-076 (bundle format and the `applyConfigImport` run).
- Q-069: `fflate` is allowed for the bundle zip archive, subject to the section 17 license gate.

## Deliverables
- Repository `packages/db/src/repositories/bundles.ts`, plus whatever read and write helpers the serializer needs for each configuration entity.
- Bundle resolvers in `packages/graphql/src/schema/admin.ts` on `ctx.sources`, with Postgres sources in `apps/api/src/sources/` and matching mock sources so `pnpm api:mock` keeps working.
- `exportConfig(scope)`: serializes the scoped configuration (partners with identifiers and groups, envelope profiles, channels without secrets or `secret_ref` values, routes with legs, rules, tenant grammars, mappings with published versions and test-case metadata, code lists with entries) into a deterministic archive keyed by entity codes, not tenant-specific ids. Writes it once to `t/<tenantId>/bundles/<bundleId>.zip` (REQ-BLOB-001) and records a `config_bundle` row with the next `version` and a manifest. Never includes secrets, users, keys, audit or tracking data (REQ-SEC-003, REQ-DB-006).
- `configBundles` with `ConfigBundle.downloadUrl` (presigned for 300 seconds, audited).
- `previewConfigImport(uploadKey)`: validates the uploaded bundle and returns a `ConfigDiff` (create, update or delete per entity code, with before and after) and a `diffHash` over the canonical diff.
- `applyConfigImport(uploadKey, expectedDiffHash)`: recomputes the diff; refuses with a `UserError` if the hash differs; otherwise applies the diff in one tenant transaction, audits it, publishes a snapshot once, and returns a `Run` as Q-076 decides (REQ-API-009).
- Every mutation is admin-only and audits (REQ-API-008).

## Acceptance criteria
- [ ] AC1 `exportConfig` of the seed tenant twice gives byte-identical archives apart from bundle id and timestamps in the manifest. The archive holds no secret value, no `secret_ref`, no user, key or audit data (REQ-SEC-003, REQ-DB-006). (WP-505 AC6.)
- [ ] AC2 Round trip: export from tenant A, then preview and apply into an empty tenant B. Tenant B's configuration then equals A's by entity code, and a second preview shows no changes. (WP-505 AC7.)
- [ ] AC3 `applyConfigImport` with a stale `expectedDiffHash` (configuration changed after preview) returns a `UserError` and applies nothing. (WP-505 AC8.)
- [ ] AC4 `applyConfigImport` returns a `Run` at once (REQ-API-009), writes audit events, and bumps the snapshot version by exactly one. (WP-505 AC9.)
- [ ] AC5 Every bundle query and mutation is admin-only; developers, operators and viewers get `FORBIDDEN` (section 15).
- [ ] AC6 Cross-tenant: no bundle query or mutation reads or writes another tenant's bundles, and an upload key under another tenant's prefix is rejected (REQ-SEC-001). (WP-505 AC11, upload-key part.)

## Test plan
- Integration tests in `apps/api/test/` with Testcontainers Postgres, the memory blob store and the memory tracking store (AC1 to AC6).
- Unit tests for canonical diff hashing and bundle serialization.
- Test names carry ids, for example `REQ-SEC-003 bundle holds no secret`.

## Out of scope
- Members, API keys, audit and counters (WP-505, done).
- CLI push and pull of bundles, and promotion between AWS accounts (WP-607).
- Admin screens (WP-512).

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver export and `configBundles` first (AC1, AC5, AC6 for export), then stop and report, so preview and apply can follow in a second PR under this package.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
