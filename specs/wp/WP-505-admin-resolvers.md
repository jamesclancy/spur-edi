# WP-505: Admin resolvers: users, keys, audit, counters, bundles
Phase: P5 · Packages: packages/graphql (admin and counters areas), packages/db (repositories), apps/api (source wiring) · Depends on: WP-501, WP-513, WP-517, WP-010, WP-012
Requirements: REQ-API-002, REQ-API-004, REQ-API-005, REQ-API-008, REQ-API-009, REQ-SEC-001, REQ-SEC-003, REQ-SEC-005, REQ-SEC-008, REQ-CNT-002, REQ-DB-006, REQ-BLOB-001; section 3 "Config bundle"; section 7 `config_bundle` and `bundles/` prefix; section 15 role matrix

Split on 2026-12-22 under the Size clause: config bundles (the bundle deliverables, AC6 to AC9, and the upload-key part of AC11) moved to WP-522. This package delivered members, API keys, audit and counters (PR #72).

## Goal
Admins manage access and promotion through the real API. They list members, invite users and change roles. They create API keys, shown once, and revoke them. They read the audit log, view and reset counters with a typed confirmation, and export, preview and apply config bundles. A bundle is a versioned export of the tenant's configuration, grammars and mappings, with secrets excluded. Applying one shows the exact diff first and refuses to apply if the diff has changed since it was previewed.

## Inputs
- Section 3 (config bundle), section 7 (`membership`, `api_key`, `audit_event`, `config_bundle`, object layout `t/<tenantId>/bundles/<bundleId>.zip`), section 12 (REQ-CNT-002), section 13, section 15 (REQ-SEC-005, REQ-SEC-008).
- WP-501: context, API key hashing, identity functions. WP-513: `ctx.audit`, `resolveUploadKey`. WP-517: `sources` sub-interfaces for every area.
- WP-010: `TrackingStore.listCounters`, `getCounter`, `resetCounter` (Q-024: admin-only scan).
- WP-012: `publishTenantConfig` (after an applied import).
- Open: Q-024 (counter listing).
- Decided: Q-070 (identity), Q-071 (API key scopes are the four role names, capped at the creator's role), Q-072 (`inviteUser`, v1), Q-073 (upload staging), Q-075 (typed confirmation), Q-076 (bundle format and the `applyConfigImport` run).
- Q-069: `fflate` is allowed for the bundle zip archive, subject to the section 17 license gate.

## Deliverables
- Repositories in `packages/db/src/repositories/`: `members.ts`, `api-keys.ts`, `audit.ts` (read side, filtered and paged by `at` then `id`), `bundles.ts`.
- Sources in `apps/api/src/sources/` and resolvers in `packages/graphql/src/schema/{admin,counters}.ts` moved onto `ctx.sources`. Mock sources keep serving `pnpm api:mock`.
- Members: `members(first, after)`, `inviteUser(email, role)` per Q-072 for v1 (an email with an existing `app_user` row gets the membership added or updated; an unknown email returns a `UserError` with code `USER_NOT_FOUND` telling the admin to have the person sign in first; no email is sent), `setRole(userId, role)`.
- API keys: `apiKeys`, `createApiKey(name, scopes)` (random 32-byte key, salted hash stored, raw key returned once in `ApiKeySecret.secret`, scopes validated per Q-071, REQ-SEC-005), `revokeApiKey(id)` (sets `revoked_at`; the key fails authentication from then on).
- Audit: `auditEvents(filter, first, after)` with every `AuditFilter` field.
- Counters: `counters(prefix)` via `listCounters` (values as decimal digit strings), `resetCounter(key, value, confirm)`. `confirm` must equal `key` exactly (reading of "typed confirmation", Q-075), or it returns a `UserError`. The reset is audited with old and new values (REQ-CNT-002).
- Bundles (Q-076):
  - `exportConfig(scope)`: serializes the scoped configuration (partners with identifiers and groups, envelope profiles, channels without secrets or `secret_ref` values, routes with legs, rules, tenant grammars, mappings with published versions and test-case metadata, code lists with entries) into a deterministic archive keyed by entity codes, not tenant-specific ids. Writes it once to `t/<tenantId>/bundles/<bundleId>.zip` (REQ-BLOB-001) and records a `config_bundle` row with the next `version` and a manifest. Never includes secrets, users, keys, audit or tracking data (REQ-SEC-003, REQ-DB-006).
  - `configBundles` with `ConfigBundle.downloadUrl` (presigned for 300 seconds, audited).
  - `previewConfigImport(uploadKey)`: validates the uploaded bundle and returns a `ConfigDiff` (create, update or delete per entity code, with before and after) and a `diffHash` over the canonical diff.
  - `applyConfigImport(uploadKey, expectedDiffHash)`: recomputes the diff; refuses with a `UserError` if the hash differs; otherwise applies the diff in one tenant transaction, audits it, publishes a snapshot once, and returns a `Run` as Q-076 decides (REQ-API-009).
- Every mutation audits (REQ-API-008). `createApiKey` audits the key id and scopes, never the raw key.

## Acceptance criteria
- [ ] AC1 `members` pages with default 50 and maximum 200 and lists only the caller's tenant (REQ-API-002, REQ-SEC-001).
- [ ] AC2 `setRole` changes a member's role, and the change takes effect on that member's next request. `inviteUser` for a user who has signed in once adds the membership; for an unknown email it returns `USER_NOT_FOUND` and writes nothing (Q-072).
- [ ] AC3 `createApiKey` returns a secret once. The database holds only a salted hash. A second read through `apiKeys` shows no secret. The key authenticates until `revokeApiKey`, then fails with `UNAUTHENTICATED` (REQ-SEC-005).
- [ ] AC4 `auditEvents` filters by entity type, entity id, actor, action and time range, and pages in a stable order. Tenant A never sees tenant B's events (REQ-SEC-008, REQ-SEC-001).
- [ ] AC5 `resetCounter` with a wrong `confirm` returns a `UserError` and leaves the counter unchanged. With the right `confirm` it sets the value and writes an audit event with old and new values. A developer gets `FORBIDDEN` (REQ-CNT-002, section 15).
- [ ] AC6 (moved to WP-522 as AC1) `exportConfig` of the seed tenant twice gives byte-identical archives apart from bundle id and timestamps in the manifest. The archive holds no secret value, no `secret_ref`, no user, key or audit data (REQ-SEC-003, REQ-DB-006).
- [ ] AC7 (moved to WP-522 as AC2) Round trip: export from tenant A, then preview and apply into an empty tenant B. Tenant B's configuration then equals A's by entity code, and a second preview shows no changes.
- [ ] AC8 (moved to WP-522 as AC3) `applyConfigImport` with a stale `expectedDiffHash` (configuration changed after preview) returns a `UserError` and applies nothing.
- [ ] AC9 (moved to WP-522 as AC4) `applyConfigImport` returns a `Run` at once (REQ-API-009), writes audit events, and bumps the snapshot version by exactly one.
- [ ] AC10 Every mutation here is admin-only, and developers, operators and viewers get `FORBIDDEN`. Counters can be read by developers, as section 14's "Counters and state" screen requires.
- [ ] AC11 Cross-tenant: no query or mutation here reads or writes another tenant's members, keys, audit events, counters or bundles. An upload key under another tenant's prefix is rejected (REQ-SEC-001).

## Test plan
- Integration tests in `apps/api/test/` with Testcontainers Postgres, the memory blob store and the memory tracking store (AC1 to AC11).
- Unit tests for canonical diff hashing and bundle serialization.
- Test names carry ids, for example `REQ-SEC-005 api key secret shown once`.

## Out of scope
- CLI push and pull of bundles, and promotion between AWS accounts (WP-607).
- Identity provider administration, invitation tables and invitation emails (Q-072, v1; revisit before the first external release).
- Admin screens (WP-512).

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver members, keys, audit and counters first (AC1 to AC5, AC10, AC11), then stop and report, so the planner can split bundles into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
