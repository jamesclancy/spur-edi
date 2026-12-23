# WP-502: Config resolvers and snapshot publish on change
Phase: P5 · Packages: packages/graphql (partners, channels, routes, rules areas), packages/db (repositories), apps/api (source wiring) · Depends on: WP-501, WP-513, WP-517, WP-012, WP-304, WP-401
Requirements: REQ-API-002, REQ-API-004, REQ-API-008, REQ-ARC-004, REQ-ARC-006, REQ-DB-001, REQ-DB-004, REQ-DB-006, REQ-CH-004, REQ-CH-005, REQ-PRT-010, REQ-PRT-011, REQ-ENV-005, REQ-SEC-001, REQ-SEC-003, REQ-SEC-008, REQ-CON-003; Q-027 decision; section 15 role matrix

## Goal
Developers manage partners, partner groups, envelope profiles, channels, routes and translation rules through the real API. Every write is validated (Zod at the boundary, cross-row rules in the repository), audited with before and after values, and followed by a fresh config snapshot for the tenant, so workers pick up the change (REQ-ARC-006). Channel secrets go only to the `SecretStore`. `testChannel` probes a channel through its adapter. `resolveTranslation` shows which rule fires, and a save that would make two rules tie is rejected.

## Inputs
- Section 7 configuration tables, section 12 (REQ-PRT-010, REQ-PRT-011, REQ-ENV-005), section 11 (REQ-CH-004, REQ-CH-005), section 13, section 15.
- WP-501: `SpurContext`, scope-auth, error mapping. WP-513: `ctx.audit`. WP-517: `sources` sub-interfaces for every area, DataLoaders.
- WP-005: Drizzle schema, `withTenant`, RLS. WP-004: Zod config schemas.
- WP-012: `publishTenantConfig(deps, tenantId)`.
- WP-304: translation rule resolver and save-time ambiguity check.
- WP-401: channel settings schema registry, `ChannelAdapter.test`, secret handling.
- Q-027 (decided): `test_indicator` is `'T'`, `'P'` or null; rules that cannot resolve to a published mapping version are rejected on write.
- Q-262 (decided by the spec owner, 2026-12-23): option 1. The ambiguity check (`findAmbiguousRules`, WP-304) runs on every change that can cause a tie, not only on rule saves. This package sets `specs/questions/Q-262.md` to answered with that decision.
- Open: Q-028 (deactivating referenced partners or channels).
- Decided: Q-074 (no new delete mutations; 'delete' means deactivate, other entities are not deletable in v1, and `deletePartner` refuses while referenced). Q-078 (channel last success is recorded on the P4 channel poll state through the WP-504 CR; until that CR is approved and implemented, `Channel.lastSuccessAt` returns null).

## Deliverables
- Repositories in `packages/db/src/repositories/`: `partners.ts` (partners, identifiers, groups and members, envelope profiles), `channels.ts`, `routes.ts` (route with inbound and outbound legs, replaced as one unit per upsert), `rules.ts`. Each runs inside `withTenant`, validates `jsonb` with the WP-004 or WP-401 schemas before insert (REQ-DB-004), and exposes batch `getMany(ids)` for the WP-517 loaders.
- Postgres-backed sources for these areas in `apps/api/src/sources/`, and the matching resolvers in `packages/graphql/src/schema/{partners,channels,routes,rules}.ts` moved from `ctx.data` to `ctx.sources`. The mock sources keep serving `pnpm api:mock`.
- Queries: `partners` (Relay connection, filter by search, active, isSelf, groupId), `partnerGroups` (Relay connection ordered by `code`, filter by search, every group of the tenant with or without members; CR-024), `partner`, `channels(direction)`, `routes`, `translationRules(filter)`, `resolveTranslation(input)`, `egressAddresses` (from deployment configuration: NAT Elastic IPs in AWS, a configured list or empty locally; REQ-ARC-004).
- Mutations: `upsertPartner`, `deletePartner`, `upsertPartnerGroup`, `upsertEnvelopeProfile`, `upsertChannel`, `setChannelSecret`, `testChannel`, `upsertRoute`, `upsertTranslationRule`.
- Validation returned as `UserError` (REQ-API-004): duplicate `code` per tenant, duplicate partner identifier `(standard, qualifier, value)`, unknown referenced ids, channel `settings` invalid for its `type` (field paths from the WP-401 schema), outbound `testIndicator` mapped to `'T'`/`'P'`/null (Q-027), rule ambiguity `AMBIGUOUS_TRANSLATION` (REQ-PRT-010, Q-262) on saving a rule, changing group members, reactivating a partner, and in the config bundle preview and apply that WP-522 built, naming the two rules that tie, and an active rule whose `pinnedVersionId` is a draft or belongs to another mapping, or whose mapping has no published version (Q-027).
- `deletePartner`: refuses with a `UserError` while routes, rules, groups or envelope profiles reference the partner. Deletion semantics for other entities follow Q-074.
- Secrets (REQ-CH-004, REQ-DB-006, REQ-SEC-003): `setChannelSecret` validates the secret against the channel type's secret schema (WP-401), writes it with `SecretStore.put`, stores only `secret_ref`, and audits the fact without values. No query or payload ever returns a secret value. `Channel.hasSecret` reflects `secret_ref`.
- `testChannel` (REQ-CH-005): loads the channel and its secret, calls the WP-401 adapter's test, and returns `ok`, `latencyMs`, `errorCode` and `message`. It never echoes the secret. It needs the developer role.
- Snapshot publish (REQ-ARC-006): after every successful mutation that changes a table feeding the snapshot, call `publishTenantConfig` for the tenant once per mutation. A publish failure surfaces as a GraphQL error with code per Q-075 and is logged with the tenant id.
- Audit (REQ-API-008, REQ-SEC-008): every mutation records `before` and `after` through `ctx.audit`, secrets redacted.

## Acceptance criteria
- [ ] AC1 For partners, groups, envelope profiles, channels, routes and rules: create, read back, update and read back through GraphQL against Postgres, with identical field values ("CRUD with audit and validation errors").
- [ ] AC2 Each mutation in AC1 writes exactly one `audit_event` with the right `action`, `entity_type`, `entity_id`, `before` (null on create) and `after` (REQ-API-008).
- [ ] AC3 Each mutation in AC1 increases the tenant's config pointer version by exactly one, and the new snapshot contains the change (REQ-ARC-006). A mutation that fails validation publishes nothing and writes no audit row.
- [ ] AC4 Invalid input returns `UserError`s with `field` paths, not GraphQL errors: empty code, duplicate code, duplicate identifier, unknown channel type, settings failing the channel type's schema, unknown referenced id (REQ-API-004, REQ-DB-004).
- [ ] AC5 `upsertRoute` accepts an outbound `testIndicator` of true, false or null, and stores `'T'`, `'P'` or null. Any stored value outside these never comes from the API (Q-027).
- [ ] AC6 `upsertTranslationRule` rejects with a `UserError` an active rule that pins a draft version, pins another mapping's version, or names a mapping with no published version (Q-027).
- [ ] AC7 `upsertTranslationRule` rejects a rule that would tie with an existing active rule on score and priority, with code `AMBIGUOUS_TRANSLATION` (REQ-PRT-010).
- [ ] AC7a Adding a partner to a second group, reactivating a partner, and importing a bundle are each rejected with `AMBIGUOUS_TRANSLATION` when they would make two active rules tie. The error names both rules, and nothing is saved or published (REQ-PRT-010, Q-262).
- [ ] AC8 `resolveTranslation` returns the winning rule, its score and all scored candidates for the section 12 scoring table cases (sender match 8, receiver 4, sender group 2, receiver group 1, priority tiebreak), and `errorCode = NO_TRANSLATION` when no candidate matches (REQ-PRT-011).
- [ ] AC9 After `setChannelSecret`, the `SecretStore` holds the value, `channel.secret_ref` is set, `hasSecret` is true, and neither the GraphQL response, the audit row, the snapshot nor the logs contain the secret value. A developer calling `setChannelSecret` gets `FORBIDDEN` (REQ-CH-004, REQ-SEC-003, section 15).
- [ ] AC10 `testChannel` against a reachable twin returns `ok: true` with `latencyMs`. Against a wrong password it returns `ok: false` with `errorCode = CHANNEL_AUTH` (REQ-CH-005).
- [ ] AC11 Cross-tenant: for every query and mutation in this package, tenant A cannot read, update or reference a row of tenant B. Referencing B's id returns a `UserError` or null, never B's data (REQ-SEC-001, REQ-DB-001).
- [ ] AC12 `partners` and `partnerGroups` paginate with default 50 and maximum 200, with opaque cursors; `partnerGroups` returns a group with no members (REQ-API-002, CR-024).
- [ ] AC13 `egressAddresses` returns the configured addresses (REQ-ARC-004).
- [ ] AC14 Operators and viewers get `FORBIDDEN` on every mutation here. Viewers can run every query here (section 15).

## Test plan
- Integration tests in `apps/api/test/` with Testcontainers Postgres, memory blob store, memory tracking store, memory secret store and the WP-401 test adapter (AC1 to AC9, AC11 to AC14).
- One integration test against the compose SFTP twin for `testChannel` (AC10), tagged integration.
- Unit tests for repository validation and test indicator mapping.
- Test names carry ids, for example `REQ-PRT-010 upsertTranslationRule rejects a tie`.

## Out of scope
- Grammars, mappings and code lists (WP-503). Monitoring, actions and `dryRunRoute` (WP-504). Counters, users, keys, audit queries and bundles (WP-505).
- New delete mutations or schema fields (Q-074 would need a CR).
- Channel adapters themselves (P4).

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver partners, groups, envelope profiles and channels first (AC1 to AC4, AC9 to AC14 for those entities), then stop and report, so the planner can split routes and rules into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
