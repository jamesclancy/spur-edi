# WP-503: Grammar, mapping and code list resolvers
Phase: P5 · Packages: packages/graphql (grammars, mappings, code lists areas), packages/db (repositories), apps/api (source wiring) · Depends on: WP-501, WP-513, WP-517, WP-012, WP-102, WP-110, WP-112, WP-201, WP-205
Requirements: REQ-GRM-001, REQ-GRM-002, REQ-GRM-004, REQ-SCR-001, REQ-SCR-008, REQ-SCR-010, REQ-SCR-011, REQ-CL-001, REQ-CL-003, REQ-API-004, REQ-API-005, REQ-API-008, REQ-ARC-006, REQ-SEC-001, REQ-SEC-007, REQ-CON-003; section 15 role matrix

## Goal
Developers edit grammars, mappings, mapping test cases and code lists through the real API. A grammar draft is validated against the frozen grammar schema and can be tried on an uploaded sample with `parseSample`. A mapping draft compiles with the WP-201 compiler, runs its test cases through the WP-205 test bench with `testMapping`, and is published only when every case passes, unless an admin overrides with a recorded reason. Published grammar and mapping versions are immutable. Every publish and every code list change rebuilds the tenant's snapshot.

## Inputs
- Section 9 (REQ-GRM-001, 002, 004), section 10 (REQ-SCR-001, 008, 010, 011), section 12 (REQ-CL-001, REQ-CL-003), section 13, section 15.
- WP-501: context, scope-auth. WP-513: `ctx.audit`, `resolveUploadKey`. WP-517: `sources` sub-interfaces for every area.
- WP-012: `publishTenantConfig`.
- WP-102: grammar loader and overlay resolver. WP-110: validation error model. WP-112: all v1 codecs merged and passing golden suites.
- WP-201: script compiler with import allowlist, source maps, 1 MB limit (REQ-SEC-007).
- WP-205: mapping test bench library (runs cases, returns diffs and errors).
- Open: Q-016 (`ctx_fixture` schema).
- Decided: Q-073 (upload staging and final test keys), Q-074 (no new delete mutations), Q-077 (approved in principle: WP-511 raises a CR adding `MappingTestCase.inputDownloadUrl` and `expectedDownloadUrl`, `MappingTestCaseResult.output` and `MappingTestReport.warnings`).

## Deliverables
- Repositories in `packages/db/src/repositories/`: `grammars.ts`, `mappings.ts` (mapping, versions, test cases), `code-lists.ts` (list and entries).
- Postgres-backed sources in `apps/api/src/sources/` and resolvers in `packages/graphql/src/schema/{grammars,mappings,code-lists}.ts` moved onto `ctx.sources`. Mock sources keep serving `pnpm api:mock`.
- Grammars: `grammars(editype, search)` (tenant grammars plus shared packs), `grammar(id)`, `saveGrammarDraft` (validates `body` against `grammar.v1.json` and resolves `extendsId` within the tenant or shared packs, REQ-GRM-001, REQ-GRM-002), `publishGrammar` (draft to published with the next `version`, checksum computed; published rows are never edited, a new draft is a new row), `parseSample(grammarId, uploadKey)` (loads the grammar with overlays, parses the upload with the matching codec, returns `ok`, `documents`, the first document's `tree` and `issues` carrying the REQ-GRM-004 fields).
- Mappings: `mappings(search)`, `mapping(id)`, `saveMappingDraft` (creates or replaces the single draft version, compiles with WP-201, and stores `compiled_js`, `source_map`, `sdk_version`, `source_hash`; compile errors return `UserError`s with file, line and column, the position written as `field: ["input", "source", "<line>", "<column>"]` per Q-236, REQ-SCR-001, REQ-SCR-008), `upsertMappingTestCase` (moves input and expected uploads to the final test keys per Q-073; `ctxFixture` validated per Q-016), `testMapping(mappingId, draft)` (runs all cases on the draft or the current published version through WP-205 and returns per-case `passed`, `diff` and `ScriptError`, REQ-SCR-011), `publishMapping(mappingId, notes, overrideReason)` (runs the tests; publishes the draft as a new immutable version and sets `current_version_id` only when all pass; with failing cases it publishes only if `overrideReason` is given by an admin, and records the reason in the audit event, REQ-SCR-010, REQ-SCR-011).
- Code lists: `codeLists`, `codeList(id)` with `entries(search, first, after)` connection, `upsertCodeList` (columns and entries, every entry's `values` keys within `columns`), `importCodeListCsv(codeListId, uploadKey, mode)` (header row must match `columns` with the key column first; `MERGE` upserts by key, `REPLACE` swaps all entries in one transaction; row errors return `UserError`s naming the line, REQ-CL-001).
- Snapshot publish after `publishGrammar`, `publishMapping`, `upsertCodeList` and `importCodeListCsv` (REQ-ARC-006, REQ-CL-003). Draft saves and test-case changes do not publish, because drafts are not in the snapshot.
- Audit on every mutation (REQ-API-008). Mapping source text is stored in the audit `after` image of drafts and publishes.

## Acceptance criteria
- [ ] AC1 `saveGrammarDraft` with a body that fails `grammar.v1.json` returns `UserError`s whose `field` paths point into `body`. A valid body saves as a draft (REQ-GRM-001).
- [ ] AC2 `saveGrammarDraft` with `extendsId` of another tenant's grammar returns a `UserError`. A shared pack or own grammar is accepted (REQ-GRM-002, REQ-SEC-001).
- [ ] AC3 `publishGrammar` yields `status = PUBLISHED`, the next version number and a checksum. A second publish of the same row and any later edit to a published row are refused (immutability).
- [ ] AC4 `parseSample` on a valid sample for each v1 editype returns `ok: true`, the document count and a tree. On an invalid sample it returns `ok: false` and issues carrying `code`, `recordId`, `path`, `fieldAddr`, `line` or `byteOffset` (REQ-GRM-004).
- [ ] AC5 `saveMappingDraft` with a disallowed import, a syntax error, or a source over 1 MB returns a `UserError` with file, line and column where they apply, and stores no compiled bundle (REQ-SCR-001, REQ-SEC-007).
- [ ] AC6 `testMapping` returns one result per case. A failing case carries a structural diff. A throwing case carries a `ScriptError` whose line and column point into the TypeScript source (REQ-SCR-011, REQ-SCR-008).
- [ ] AC7 `publishMapping` with all cases passing creates version N+1, makes it `currentVersion`, and leaves the previous version unchanged. With a failing case and no override it returns a `UserError` and publishes nothing (REQ-SCR-010, REQ-SCR-011).
- [ ] AC8 `publishMapping` with a failing case and an `overrideReason` publishes when called by an admin and records the reason in the audit event. Called by a developer, it returns a `UserError` and publishes nothing (REQ-SCR-011).
- [ ] AC9 `importCodeListCsv` in `MERGE` mode updates existing keys and adds new ones. In `REPLACE` mode the list afterwards holds exactly the CSV rows. A bad row returns a `UserError` naming its line, and nothing is written (REQ-CL-001).
- [ ] AC10 `publishGrammar`, `publishMapping`, `upsertCodeList` and `importCodeListCsv` each bump the snapshot version by one, and the new snapshot contains the change. `saveGrammarDraft`, `saveMappingDraft` and `upsertMappingTestCase` do not bump it (REQ-ARC-006, REQ-CL-003).
- [ ] AC11 Every mutation writes one audit event with before and after (REQ-API-008).
- [ ] AC12 Cross-tenant: tenant A cannot read, test, publish or import into tenant B's grammars, mappings, test cases or code lists, and cannot use an upload key under B's prefix (REQ-SEC-001).
- [ ] AC13 Operators and viewers get `FORBIDDEN` on every mutation here and on `parseSample` and `testMapping`. Viewers can read grammars, mappings and code lists (section 15).

## Test plan
- Integration tests in `apps/api/test/` with Testcontainers Postgres, the memory blob store and the real WP-201 compiler, WP-205 test bench and codecs (AC1 to AC13).
- Fixtures: sample files from `packages/test-fixtures` for each editype. One small mapping with two passing cases and one failing case.
- Test names carry ids, for example `REQ-SCR-011 publishMapping blocked by a failing case`.

## Out of scope
- Grammar-generated TypeScript types for the editor (WP-206, consumed by WP-511).
- The Q-077 schema fields. WP-511 raises their CR. Their real resolvers are planned once the spec owner approves it, and are not part of this package.
- Code list CSV export (client-side in WP-515, split from WP-509, from the `entries` connection).
- Config bundles (WP-522).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
