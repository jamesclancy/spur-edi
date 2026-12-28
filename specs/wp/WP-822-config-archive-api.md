# WP-822: Archive and restore configuration items, with a where-used check (CR-087)
Phase: P8 · Packages: packages/db (schema, migration, repositories with reference checks, bundle export and import), packages/config-compiler (skip archived), packages/graphql (`archiveConfigItem`, `restoreConfigItem`, `usages`, `includeArchived`, emitted SDL, mock), apps/api (`schema.graphql`) · Depends on: WP-502, WP-502b, WP-503, WP-012, WP-522, WP-719
Requirements: REQ-API-012, REQ-API-004, REQ-API-008, REQ-ARC-006; section 15 role matrix (archive row); CR-087; Q-964; Q-074; P8 backlog entry 3

## Goal
Developers and Admins archive and restore the nine config item kinds. Archived items leave lists,
pickers and the snapshot but still resolve in traces, artifacts and audit entries. Archiving is refused
while an active item refers to the target, and `usages` shows those references beforehand.

## Inputs
CR-087 as approved; `deletePartner` and `references()` in `packages/db/src/repositories/partners.ts`
as the reference-check pattern; bundle import's delete-as-deactivate (Q-074); the config compiler;
the translation-rule tie check (WP-502b).

## Deliverables
1. `archived_at` columns (expand-only migration).
2. A reference map per kind (who refers to what) used by both `usages` and the archive refusal.
3. Mutations and query per CR-087; list fields with `includeArchived`; `archivedAt` on types.
4. Archive of channel, route, rule, partner also sets `active = false`; restore leaves inactive and
   re-runs the code-uniqueness and rule-tie checks.
5. Snapshot compile skips archived rows; bundle export skips them; import restores a named archived item
   and the diff says so.

## Acceptance criteria
- [ ] AC1 Archiving a channel used by an active route leg answers `IN_USE` with the route in `usages`;
  after the route is archived the channel archives (REQ-API-012).
- [ ] AC2 An archived item is absent from its list unless `includeArchived: true`, absent from the next
  snapshot, and an artifact that names it still resolves the item in `artifact` and `trace`.
- [ ] AC3 Restore of a rule that would tie with an active rule answers CONFLICT and changes nothing
  (WP-502b rule).
- [ ] AC4 Every archive and restore writes an audit entry and publishes one snapshot (REQ-API-008,
  REQ-ARC-006).
- [ ] AC5 Viewer and Operator get FORBIDDEN; cross-tenant tests for each new field (REQ-SEC-001).
- [ ] AC6 A bundle exported after archiving leaves the item out; importing a bundle that names an
  archived item restores it with a diff line (Q-964).
- [ ] AC7 `usages` is correct for every kind's reference types (table-driven test over the reference
  map).

## Test plan
Repository tests against Postgres; resolver tests; config-compiler and bundle tests.

## Out of scope
Console (WP-823); hard delete (Q-964).

## Frozen contracts
`apps/api/schema.graphql` and `packages/db/schema` through CR-087.

## Size
About 1,300 to 1,500 changed lines, not counting the emitted SDL and migration snapshot.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
