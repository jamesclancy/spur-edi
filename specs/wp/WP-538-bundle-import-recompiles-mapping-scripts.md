# WP-538: Bundle import recompiles every mapping version and draft from its source
Phase: P5 · Packages: apps/api (`src/sources/bundles.ts`, a new `src/sources/bundle-recompile.ts`, `src/sources/mappings.ts` for the shared compile helper only, their tests), packages/db (`src/repositories/bundle-import.ts`: comments and the `SPEC-Q-217` point 8 marker only, plus fixture scripts in its tests if they go through the API), tools/holdout-runner (test bundle fixtures only, if one carries a script that is not the compiler's output) · Depends on: WP-537
Requirements: REQ-SCR-001, REQ-SCR-011, REQ-SEC-003, REQ-SEC-007, REQ-API-008, REQ-API-009, REQ-CON-008; section 3 "Config bundle", section 7 `mapping_version`, section 13 `previewConfigImport`, `applyConfigImport`, `saveMappingDraft`, `publishMapping`; Q-217 points 2, 5 and 8; Q-526; Q-655, Q-656, Q-657 (conservative readings)

Decided by the spec owner on 2026-12-25, to be done before the G5 gate. Security follow-up from the review of PR #314 (WP-537).

## Goal
An imported config bundle can no longer bring in a mapping script that differs from the source a developer reads. On `previewConfigImport` and `applyConfigImport`, every mapping version and draft in the bundle is compiled from its `source` with the same compiler and options that `saveMappingDraft` uses before `publishMapping` (`compileMapping` from `@spur/script-runtime`, entry path `MAPPING_ENTRY_PATH`, the same import allow-list and 1 MB limit). The stored `compiled_js`, `source_map` and `sdk_version` come from that compile, never from the bundle. A bundle whose script, source map or SDK version differs from the fresh compile, or whose source does not compile, is refused with `CONFIG_INVALID` naming the mapping and version, before anything is written. This closes Q-217 point 8. No frozen contract changes.

## Inputs
- Q-217 point 8 ("import recompiles each added version and refuses one that does not compile under the import allow-list"); Q-217 point 5 (a clean preview means apply is not refused for a bundle fault; faults are `BAD_USER_INPUT` at preview and a `CONFIG_INVALID` `UserError` on `uploadKey` at apply).
- `packages/script-runtime/src/compile.ts`: `compileMapping`, `sourceHash`; `abi.ts`: `SDK_VERSION`, `MAX_SOURCE_BYTES`.
- `apps/api/src/sources/mappings.ts` `saveDraft`: how a draft is compiled today (`compileMapping({ entry: { path: MAPPING_ENTRY_PATH, source } })`, no `libModules`).
- `apps/api/src/sources/bundles.ts` `load()` (after WP-537): `readBundleArchive`, `parseBundleEntities`, `splitMappingExtras`; it runs once per preview and per apply, outside the transaction.
- `packages/db/src/repositories/bundle-import.ts`: `versionSchema` (`compiledJs` and `sourceMap` nullable), `checkMapping` (the `sourceHash` check), the `SPEC-Q-217 (point 8)` marker, and the published-version rule of Q-217 point 2 (a version number the target already has as published is kept, never rewritten).
- `packages/db/src/repositories/bundles.ts`: export writes each version's stored `compiledJs`, `sourceMap` and `sdkVersion`.

## Deliverables
1. **Shared compile helper.** One function in `apps/api` (for example `compileMappingSource(source)` next to `MAPPING_ENTRY_PATH`) that both `saveDraft` and the import call, so the import cannot drift from the publish path's compiler options. `saveDraft` behaviour is unchanged.
2. **Recompile step.** `apps/api/src/sources/bundle-recompile.ts`, called from `load()` after `parseBundleEntities` and before `splitMappingExtras`, so preview and apply run it the same way and it needs no transaction. For each mapping of the bundle, each entry of `versions` and its `draft` (WP-537):
   - the source is compiled with the shared helper;
   - a compile failure refuses the bundle: `CONFIG_INVALID`, message `mappings <code> version <n> does not compile` (or `draft version <n>`), with the first diagnostic's line and column and no source text (Q-656 for drafts);
   - a bundle `compiledJs`, `sourceMap` or `sdkVersion` that is not equal to the fresh compile's refuses the bundle: `CONFIG_INVALID`, message `mappings <code> version <n> carries a compiled script that does not match its source` (Q-655);
   - otherwise the entity passed on has `compiledJs`, `sourceMap`, `sdkVersion` and `sourceHash` replaced by the compile's output, so what the repository stores is the compiler's, even if a later change loosened the equality check.
   The step stops at the first refusal; compiles run one at a time.
3. **Compile limits.** Before compiling, the step counts the versions and drafts and their source bytes. More than 2,000 compiles or 64 MiB of mapping source in one bundle is refused with `CONFIG_INVALID` naming the limit (Q-657). Each source over `MAX_SOURCE_BYTES` is refused by the compiler's own diagnostic, as at `saveMappingDraft` (REQ-SEC-007).
4. **Repository.** `packages/db` keeps the `sourceHash` check (it still guards direct repository callers) and loses the "taken from the bundle until the compiler lands" comment and the `SPEC-Q-217 (point 8)` marker, replaced by a comment that the API recompiles before calling it. No schema or query change.
5. **Fixtures.** API test bundles and any holdout-runner test fixture that carries a hand-written script (for example `compiledJs: 'module.exports = () => {}'` in `apps/api/test/bundles.int.test.ts`) are rebuilt with `compileMapping`. Repository tests that call `applyConfigImport` directly may keep their placeholder scripts.
6. **Question files.** Q-655, Q-656 and Q-657 updated with the decision, and `SPEC-Q-655`, `SPEC-Q-656`, `SPEC-Q-657` markers placed where the readings are coded.

## Acceptance criteria
- [ ] AC1 Applying a bundle with a new published version and a draft stores, for both, `compiled_js`, `source_map` and `sdk_version` equal to `compileMapping` of their source with the publish path's options; the test compiles the source itself and compares (REQ-SCR-001, Q-217 point 8).
- [ ] AC2 Tampered bundle: a bundle built by the test from a valid export, whose one published version's `compiledJs` is replaced (same `source` and a correct `sourceHash`, the manifest checksums recomputed so the archive itself is well formed), is refused by `previewConfigImport` with `BAD_USER_INPUT` and by `applyConfigImport` with a `CONFIG_INVALID` `UserError` on `uploadKey`, each naming the mapping code and version number. After the apply attempt, no `mapping_version`, `mapping`, `mapping_test_case`, test file blob, audit event or run was written, and the tenant's config snapshot was not republished (Q-217 point 5, REQ-SEC-003). The same holds for a tampered `sourceMap`, a tampered `sdkVersion`, and a tampered draft script.
- [ ] AC3 A bundle with a published version whose source does not compile (a syntax error, and separately a disallowed import such as `node:fs`) is refused at preview and at apply with `CONFIG_INVALID` naming the mapping and version and the diagnostic's line and column; nothing is written. A draft whose source does not compile is refused the same way (SPEC-Q-656, REQ-SCR-001).
- [ ] AC4 A version or draft with a `null` `compiledJs` or `sourceMap` in the bundle is refused as a mismatch, even when its source compiles (SPEC-Q-655).
- [ ] AC5 Older bundles: a bundle exported from main before this change (an existing fixture, published versions created through `saveMappingDraft` and `publishMapping`, without drafts) previews and applies as before, with the same changes and the same diff hash as on main; a bundle without mappings is not compiled at all (Q-217, REQ-API-009).
- [ ] AC6 Preview and hash: for any bundle that is accepted, the preview's changes and `diffHash` equal what main gives for that bundle, because the stored script then equals the bundle's; applying with that hash succeeds. A bundle that differs from an accepted one only in a compiled script is refused rather than given another hash (REQ-API-009).
- [ ] AC7 Export then import round trip: a tenant whose mappings were saved and published through the API exports a bundle that imports into an empty tenant without a refusal, and the imported versions' scripts are byte-equal to the source tenant's (REQ-SCR-001, Q-655).
- [ ] AC8 No log line, audit value or `UserError` message produced by the import holds mapping source, compiled script, source map or compiler diagnostic text beyond the line and column; a test captures the logger and the audit entries of AC2 and AC3 and checks for a marker string placed in the source and the script (REQ-CON-008, REQ-API-008).
- [ ] AC9 Limits: a bundle over the compile-count or source-byte limit of Q-657 is refused before the first compile; a source over 1 MB is refused with the compiler's diagnostic (REQ-SEC-007, SPEC-Q-657).
- [ ] AC10 `saveMappingDraft` and the import call the same compile helper; a unit test proves the import passes the same entry path and no lib modules (REQ-SCR-001).
- [ ] AC11 Versions the target already holds as published are still never rewritten (Q-217 point 2); the recompile only decides whether the bundle is accepted and what new rows store.

## Test plan
- `apps/api` unit tests for `bundle-recompile.ts` with inline bundles: AC3, AC4, AC9, AC10, and the replacement of the four fields.
- `apps/api` integration tests on the test database (beside `test/bundles.int.test.ts` and `test/bundle-drafts.int.test.ts`) for AC1, AC2, AC5 to AC8, AC11; the tampered bundle of AC2 is built with `buildBundleArchive` from a real export so only the script differs.
- Test names carry the ids, for example `Q-217 REQ-SCR-001 a bundle whose compiled script does not match its source is refused before any write`.
- No golden file changes are expected; if a fixture bundle changes, it is rebuilt by its generator and the PR says why.

## Out of scope
- Recompiling versions already stored in a tenant, or a migration that recompiles stored scripts after a compiler upgrade (Q-655 option 2 would bring this up).
- Tenant shared modules under `@lib/*`: the publish path compiles without them today; the import follows it.
- Exporting drafts or test case bytes (SPEC-Q-572), the bundle format version, and the mock preview in `@spur/graphql`.
- Any change to `apps/api/schema.graphql` or `packages/db/schema` (frozen). If one turns out to be needed, write a CR and stop.

## Size
About 600 to 1,000 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
