# WP-537: Config bundles carry a draft mapping version and test cases, so a scenario can publish one (Q-526)
Phase: P5 · Packages: packages/domain (`src/config/bundle-archive.ts` from WP-536, only if the entity file shape is declared there), packages/db (`src/repositories/bundle-import.ts` and its tests), apps/api (`src/sources/bundles.ts`, the test-case blob writes, their tests), tools/holdout-runner (`test/actions.int.test.ts`, its bundle fixture) · Depends on: WP-536, WP-522, WP-314l, WP-205
Requirements: REQ-API-008, REQ-API-009, REQ-SCR-011, REQ-SEC-003, REQ-BLOB-001; section 3 "Config bundle", section 7 `mapping_version`, `mapping_test_case`; section 13 `previewConfigImport`, `applyConfigImport`, `publishMapping`; CR-037 section 9; Q-526 (decided 2026-12-25), Q-217 points 1 and 2, Q-250 point 7; Q-572 (conservative reading)

## Goal
A config bundle may carry, for a mapping, one draft version and that mapping's test cases with their input and expected bytes. Importing it writes the draft and the test cases, so a holdout scenario tenant has a draft that a `developer` can publish without an admin override, and the next file is translated with the new version. WP-314l AC5's positive path ("publishes a draft from the bundle and the next file uses the new version") is then proven on the real local stack. No frozen contract changes: `mapping_version` already has status `draft` and `mapping_test_case` already exists, and the bundle is a zip, not part of the SDL.

## Inputs
- Q-526 and its decision; WP-314l AC5; `tools/holdout-runner/test/actions.int.test.ts` (`// SPEC-Q-526`: only the operator's `FORBIDDEN` and the developer's `CONFLICT` are proven on the stack).
- `packages/db/src/repositories/bundle-import.ts`: `mappingSchema` (`versions` published only; `testCases` metadata only, "never imported", SPEC-Q-217); the version rules of Q-217 point 2.
- `apps/api/src/sources/mappings.ts`: test file keys (Q-073, write-once), `TEST_FILE_MAX_BYTES`, how `saveMappingTestCase` stores bytes.
- `packages/db/schema` (frozen): `MAPPING_VERSION_STATUSES = ['draft', 'published']`, `mappingTestCase`.

## Deliverables
1. **Format.** A bundle mapping entry may have `draft` (one version object with the published version fields, its `version` number above every published one) and each `testCases` entry may have `input` and `expected` as base64 bytes, each within `TEST_FILE_MAX_BYTES`. Both are optional; the format version stays 1 (SPEC-Q-572). Export does not write them (SPEC-Q-572).
2. **Import of drafts.** Apply writes the draft as the mapping's draft version, with the importing admin as `created_by`. A target that already has a draft for the mapping with other content refuses the bundle with `CONFIG_INVALID` naming the mapping; an identical draft is left as it is. A draft's `sourceHash` must match its `source`, as for published versions.
3. **Import of test cases.** A test case with `input` and `expected` is created when the target has no test case of that name for the mapping; the bytes go to new write-once test file keys through the API's blob store before the transaction, as `saveMappingTestCase` stores them. One with the same name and other content refuses the bundle with `CONFIG_INVALID`; an identical one is skipped. Entries without bytes keep today's rule: never imported (Q-217 point 1).
4. **Preview.** `previewConfigImport` lists the draft and the new test cases as changes of the mapping, and the diff hash covers them.
5. **Audit.** The apply's audit entries record the draft and test cases written, without file bytes (REQ-API-008, REQ-CON-008).
6. **Runner test.** The WP-314l integration test's bundle carries a draft and passing test cases; the developer publishes it, and the next dropped file is translated with the new version. The `// SPEC-Q-526` marker is removed.

## Acceptance criteria
- [ ] AC1 Applying a bundle with a draft and two test cases with bytes creates one draft version and two test cases whose stored bytes equal the bundle's (REQ-SCR-011, Q-526 decision).
- [ ] AC2 After that apply, `publishMapping` by a `developer` with no `overrideReason` succeeds because the imported test cases pass, and by an `operator` answers `FORBIDDEN` (REQ-SCR-011, section 15 role matrix).
- [ ] AC3 On the local stack, a holdout scenario whose bundle carries a draft publishes it as `developer`, and the next file's output matches the new version's expected file (WP-314l AC5, CR-037 section 9).
- [ ] AC4 A bundle whose draft differs from a draft already in the target is refused with `CONFIG_INVALID` naming the mapping; nothing is written, including no blob (Q-217 point 2 extended).
- [ ] AC5 A draft whose `sourceHash` does not match its `source`, a draft version not above the published ones, or test case bytes over `TEST_FILE_MAX_BYTES` are refused with `CONFIG_INVALID` before anything is written (REQ-SEC-003, Q-217 point 5).
- [ ] AC6 A bundle without drafts or test case bytes imports exactly as before; `exportConfig` output is byte-identical to main's for the existing fixtures (Q-217, SPEC-Q-572).
- [ ] AC7 Preview lists the draft and test cases, and applying with the preview's hash succeeds; a changed bundle gives another hash (REQ-API-009).
- [ ] AC8 No log line or audit value holds test file bytes or mapping source (REQ-CON-008).

## Test plan
- `packages/db` repository tests with a test database for AC1, AC4 to AC7.
- `apps/api` bundle source tests with the memory blob store for the blob writes and AC2.
- The holdout runner integration test for AC3.
- Test names carry the ids, for example `Q-526 REQ-SCR-011 an imported draft with passing test cases is published by a developer`.

## Out of scope
- Exporting drafts or test case bytes (SPEC-Q-572; a later change if the spec owner wants round trips).
- A holdout format step that saves a draft (Q-526 option 2).
- Any change to `packages/db/schema` or `apps/api/schema.graphql`. If one turns out to be needed, write a CR and stop.

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
