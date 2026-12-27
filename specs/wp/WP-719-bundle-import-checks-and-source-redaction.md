# WP-719: Bundle import checks, rollback clean-up, grammar name collisions and mapping source in audits
Phase: P7 · Packages: apps/api (`sources/bundles.ts`, `sources/bundle-mapping-extras.ts`, `sources/grammars.ts`, `sources/mappings.ts`, `destinations.ts`), packages/graphql (`config-audit.ts`, mock source) · Depends on: WP-522, WP-537, WP-538, WP-516, WP-531
Requirements: REQ-API-008, REQ-API-009, REQ-SEC-008, REQ-CH-013; section 13 (`previewConfigImport`, `applyConfigImport`, `publishGrammar`, `saveMappingDraft`, `publishMapping`); Q-587, Q-655, Q-749; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: Q-587 (#301) "a full settings-schema check of channels in imported bundles"; #302 review "a tenant grammar draft can be published at the same name and version as a shared grammar it does not extend"; #314 (WP-537) "published mapping versions in bundle previews and audit entries still contain their source"; #314 review "when a bundle import transaction rolls back, delete the test files already stored"; #317 review "the `saveMappingDraft` and `publishMapping` audit entries still contain the mapping source"

## Goal
Bundle imports check every channel's settings against its registered schema, not only the destination
rule (Q-587). When an import transaction rolls back, the test files it already stored are deleted as
far as possible. Publishing a tenant grammar at the name and version of a shared grammar it does not
extend is refused. Mapping audit images and import previews carry a source digest instead of the source (Q-749,
decided 2026-12-26).

## Inputs
- `apps/api/src/sources/bundles.ts:150,279,302,314-316,334-337`; `bundle-recompile.ts:161-175` (`mappingAuditImage`); `sources/grammars.ts:330-336,434-444`; `packages/graphql/src/config-audit.ts:166-167`; `sources/mappings.ts:340-344,474-494`; the API channel registry.

## Deliverables
1. Import preview and apply validate each channel's settings with the registered adapter's schema; failures are diff `UserError`s naming the channel and field (`// SPEC-Q-587` removed).
2. On rollback, delete the stored test files (best effort, failures logged with keys only) and say so in the run's error.
3. `publishGrammar` refuses a tenant draft whose editype, message type and version equal a shared grammar's unless the draft extends it, with `CONFLICT` and a message naming the shared grammar.
4. Marked `// Q-749`: audit images of mapping versions use `sourceSha256` and `sourceBytes`; `previewConfigImport` changes carry the digest; the diff hash is computed over the digest.

## Acceptance criteria
- [ ] AC1 Importing a bundle whose channel settings miss a required field of its type is refused at preview and apply with a `UserError` naming the channel and field (Q-587).
- [ ] AC2 An import that fails after storing test files leaves none of them in the blob store (memory and local S3 tests) and the run error says the import was rolled back (backlog #314 review).
- [ ] AC3 Publishing a tenant grammar at a shared grammar's name and version without `extends` answers `CONFLICT`; with `extends` it is allowed as before (backlog #302 review). Q-877: a draft whose version another grammar row already holds (a shared pack of the same name and version loaded after the draft was made) is renumbered to the next free version on save and on publish, as Q-245 does; the `CONFLICT` stays only as a guard for a pack that lands while the publish runs.
- [ ] AC4 No `audit_event` written by `saveMappingDraft`, `publishMapping` or an import, and no import preview, contains mapping source; each shows the digest and length (REQ-API-008, backlog #314 and #317).
- [ ] AC5 An import preview made before this change cannot be applied after it (the diff hash differs) and answers the existing hash-mismatch error (Q-749 point 2).

## Test plan
API integration tests through the existing harness; graphql audit unit tests.

## Out of scope
Asynchronous import (WP-720). Recompiling old versions (WP-721).

## Size
About 600 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
