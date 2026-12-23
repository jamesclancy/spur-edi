# WP-502b: Route and translation rule resolvers, and the ambiguity check
Phase: P5 · Packages: packages/graphql (routes, rules areas; the partner mutations' ambiguity check), packages/db (repositories, bundle import), apps/api (source wiring) · Depends on: WP-502, WP-304, WP-522
Requirements: REQ-API-002, REQ-API-004, REQ-API-008, REQ-ARC-006, REQ-DB-001, REQ-DB-004, REQ-PRT-010, REQ-PRT-011, REQ-SEC-001, REQ-SEC-008; Q-027, Q-262; section 15 role matrix

## Goal
Developers manage routes and translation rules through the real API, with the validation, audit and snapshot publish of WP-502. `resolveTranslation` shows which rule fires. No change that would make two active rules tie can be saved, whichever screen or import it comes from. Split from WP-502 on 2026-12-23.

## Inputs
- Section 7 configuration tables, section 12 (REQ-PRT-010, REQ-PRT-011), section 13, section 15.
- WP-502: the partner and channel repositories, sources, config lock, audit helper and test environment. Follow their patterns.
- WP-304: `resolveTranslation` and `findAmbiguousRules`. WP-522: config bundle preview and apply. WP-012: `publishTenantConfig`.
- Q-027 (decided): `test_indicator` is `'T'`, `'P'` or null; rules that cannot resolve to a published mapping version are rejected on write.
- Q-262 (decided by the spec owner, 2026-12-23): option 1. The ambiguity check (`findAmbiguousRules`, WP-304) runs on every change that can cause a tie, not only on rule saves. This package sets `specs/questions/Q-262.md` to answered with that decision.
- Q-268 point 3: a field left out of an upsert keeps its value.

## Deliverables
- Repositories `routes.ts` (route with inbound and outbound legs, replaced as one unit per upsert) and `rules.ts` in `packages/db/src/repositories/`, inside `withTenant`, with `jsonb` validated before insert (REQ-DB-004) and batch `getMany(ids)` for the loaders.
- Postgres-backed sources for both areas, and the resolvers in `packages/graphql/src/schema/{routes,rules}.ts` moved from `ctx.data` to `ctx.sources`. The mock sources keep serving `pnpm api:mock`.
- Queries `routes`, `translationRules(filter)` and `resolveTranslation(input)`; mutations `upsertRoute` and `upsertTranslationRule`.
- `UserError`s for unknown referenced ids, `testIndicator` (Q-027), an active rule whose `pinnedVersionId` is a draft or belongs to another mapping or whose mapping has no published version (Q-027), and `AMBIGUOUS_TRANSLATION` naming the two rules that tie.
- The ambiguity check on saving a rule, changing group members, reactivating a partner, and in the bundle preview and apply. It runs in the same transaction as the write, under WP-502's config lock, so two saves at once cannot create a tie together.
- One audit event and one snapshot publish per successful mutation, as in WP-502.

## Acceptance criteria
- [ ] AC1 Routes and rules: create, read back, update and read back through GraphQL against Postgres, with identical field values.
- [ ] AC2 Each mutation writes exactly one `audit_event` with the right `action`, `entity_type`, `entity_id`, `before` (null on create) and `after` (REQ-API-008).
- [ ] AC3 Each mutation increases the config pointer version by exactly one, and the new snapshot contains the change. A mutation that fails validation publishes nothing and writes no audit row (REQ-ARC-006).
- [ ] AC4 An empty code, a duplicate code and an unknown referenced id return `UserError`s with `field` paths (REQ-API-004, REQ-DB-004).
- [ ] AC5 `upsertRoute` accepts an outbound `testIndicator` of true, false or null, and stores `'T'`, `'P'` or null. Any stored value outside these never comes from the API (Q-027).
- [ ] AC6 `upsertTranslationRule` rejects with a `UserError` an active rule that pins a draft version, pins another mapping's version, or names a mapping with no published version (Q-027).
- [ ] AC7 `upsertTranslationRule` rejects a rule that would tie with an existing active rule on score and priority, with code `AMBIGUOUS_TRANSLATION` (REQ-PRT-010).
- [ ] AC7a Adding a partner to a second group, reactivating a partner, and importing a bundle are each rejected with `AMBIGUOUS_TRANSLATION` when they would make two active rules tie. The error names both rules, and nothing is saved or published (REQ-PRT-010, Q-262).
- [ ] AC7b Two saves at the same time that would tie only together end with one saved and one rejected (REQ-PRT-010, Q-262).
- [ ] AC8 `resolveTranslation` returns the winning rule, its score and all scored candidates for the section 12 scoring table cases (sender match 8, receiver 4, sender group 2, receiver group 1, priority tiebreak), and `errorCode = NO_TRANSLATION` when no candidate matches (REQ-PRT-011).
- [ ] AC9 For every query and mutation here, tenant A cannot read, update or reference a row of tenant B (REQ-SEC-001, REQ-DB-001).
- [ ] AC10 Operators and viewers get `FORBIDDEN` on every mutation here. Viewers can run every query here (section 15).

## Test plan
- Integration tests in `apps/api/test/` with WP-502's test environment (Testcontainers Postgres). Unit tests for repository validation and test indicator mapping.

## Out of scope
- `dryRunRoute`, `submitInbound` and `resendArtifacts` (WP-504). New delete mutations (Q-074).

## Size
About 1,400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
