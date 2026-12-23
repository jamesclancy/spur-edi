# WP-205: Mapping test bench library and `spur mapping test`
Phase: P2 · Packages: packages/script-runtime (src/test-bench), apps/cli (new) · Depends on: WP-201, WP-203, WP-204, WP-102, WP-110, WP-112
Requirements: REQ-SCR-011, REQ-SCR-008, REQ-SCR-001, REQ-SCR-009, REQ-CON-003, REQ-CON-010; section 14 "Mapping studio behaviour" (structural diff, test bench warnings); section 6 `apps/cli`; Q-016

## Goal
A test bench library runs a mapping's test cases and reports, per case, whether it passed, a structural diff when it did not, and a `ScriptError` with the TypeScript location when the script threw (REQ-SCR-011, REQ-SCR-008). Each case holds an input file, a context fixture and an expected output, as `mapping_test_case` stores them. The bench compiles the mapping (WP-201), parses the input with the source grammar and codec, runs it in the sandbox with a host built from the fixture (WP-202 to WP-204), and compares the outputs with the expected file parsed by the target grammar. The library's result maps one to one onto the GraphQL `MappingTestReport` (`passed`, `failed`, `cases[] { passed, diff, error }`), so WP-503 can serve `testMapping` and gate `publishMapping` with it. `apps/cli` exists with one command, `spur mapping test`, which runs the bench on a local folder and exits non-zero when a case fails, for CI.

## Inputs
- Section 10 (REQ-SCR-011, 008, 001, 009), section 13 types `MappingTestReport`, `MappingTestCaseResult { testCase passed diff error }`, `ScriptError { code message file line column }`, `MappingTestCaseInput { ctxFixture }` (read only, `apps/api/schema.graphql` is frozen), section 7 `mapping_test_case (input_blob_key, ctx_fixture jsonb, expected_blob_key)`, section 14.
- WP-201 compiler; WP-202 runtime; WP-203 runtime and prelude; WP-204 `createScriptHost` and context services.
- WP-102 grammar loader with overlays; WP-110 validation issues; WP-112 (all v1 codecs merged and passing their golden suites): `createCodecRegistry`, `parseDocument`, `serializeDocument`, `treeEquals` from `@spur/edi-core`.
- Q-016: `ctx_fixture` has only a base schema in `packages/domain` until the SDK context is frozen (it now is). Decided (2026-12-22): Q-227 (fixture fields, expected-output semantics, CLI folder layout, inline fixture data; also the Q-016 `ctx_fixture` decision) and Q-226 (lib modules are an in-memory map; the CLI reads `lib/`).
- WP-503 consumes this library from the API (its AC6 to AC8); its assumptions are kept: the caller passes bytes and grammars, and the library does no blob or database I/O.

## Deliverables
- `packages/script-runtime/src/test-bench/`:
  - `ctxFixtureSchema` (Zod), exported so WP-503 can validate `upsertMappingTestCase` input. Per Q-227 it has: `route { code }`, `partners { from, to }` (`code`, `name`, `attributes`), `envelope` (`controlRef`, `test`, `sender`, `receiver`), `now` (ISO instant; default fixed `2026-01-01T00:00:00Z`), `randomSeed`, `codeLists` (inline lists by code, with columns and entries), `counters` (start values by key), `state` (entries by namespace and key) and `expect` (`{ outcome: 'ok' | 'skip' | 'fail', code? }`, default `ok`). Every field optional with documented defaults; unknown keys rejected; secret-named keys rejected as in the `packages/domain` base schema.
  - `runMappingTests({ mapping, libModules?, cases, grammars, runtime, limits? })`:
    - `mapping`: `{ source, from: { editype, messageType }, to: { editype, messageType } }`. The source is compiled once with WP-201. A compile failure returns every case as failed with the compile diagnostic as its `error`, and a report-level `compileErrors` list.
    - `cases`: `[{ id, name, input: Uint8Array, expected: Uint8Array | null, ctxFixture }]`.
    - `grammars`: a grammar source the caller supplies (tenant grammars and shared packs), resolved with WP-102.
    - For each case: parse the input with the `from` grammar's codec (input parse errors fail the case with the issues listed in the diff); run in one session opened for the whole report, with a memory tracking store and snapshot built from the fixture; then compare per Q-227:
      - the outputs (`outputs` then `emitted`, in order) against the expected file parsed with the `to` grammar, as trees with `treeEquals`; an expected file holding several documents in the `to` editype's own way (an interchange, a JSON array) lists them in order;
      - the outcome against the fixture's `expect`: a case expecting `skip` or `fail` (with its tenant code) has no expected file.
    - Result: `{ passed, failed, cases: [{ id, passed, diff: string | null, error: { code, message, file?, line?, column? } | null, output }], compileErrors }`, matching the GraphQL types. `output` (the produced trees) is included for the Q-077 follow-up but not required by the current schema.
  - The structural diff: a stable text format listing, per document, added, removed and changed records and fields by node path (`SG25[3]/QTY[1]`) and field address, with expected and actual values; deterministic for the same inputs.
- `apps/cli/` (new, `@spur/cli`, MIT, ESM, bin `spur`), argument parsing with `node:util` `parseArgs` (no new dependency):
  - `spur mapping test <dir> [--json] [--case <name>]`. Folder layout per Q-227: `mapping.ts`, `mapping.json` (`from` and `to` editype and message type, as the `mapping` row stores them), optional `lib/` for `@lib/*` modules, optional `grammars/` (YAML or JSON grammar files, merged with the shared packs of `@spur/grammar-packs`), and `cases/<name>/` with `input.*`, `expected.*` and `ctx.json`.
  - Human output: one line per case with pass or fail, then each failing case's diff or error with the TypeScript location. `--json` prints the report.
  - Exit codes: 0 when every case passes, 1 when any case fails or the mapping does not compile, 2 for usage errors and an unreadable folder or fixture (section 18 "exit codes for CI").
- Part 2 (see Size): section 14 usage warnings: the bench reports a warning when the mapping never sets an output field marked `usage: required` in the `to` grammar, and when it reads an input field marked `not-used` in the `from` grammar. Read tracking uses an internal, test-bench-only option of the WP-203 runtime and the WP-202 host, not a port change. Each warning has a node path and field address. The report gains `warnings`, ready for the Q-077 schema field.

## Acceptance criteria
- [ ] AC1 With a mapping and three cases (one passing, one whose output differs from the expected, one that throws), the report has `passed: 1`, `failed: 2`, one result per case, a non-empty `diff` for the differing case and an `error` for the throwing case (REQ-SCR-011).
- [ ] AC2 The diff of a failing case names each differing node path and field address with expected and actual values, and is identical across two runs (section 14, section 18 minimum "Diff output for failing cases").
- [ ] AC3 The throwing case's `error` carries `MAPPING_ERROR`, the message, and the TypeScript file, the line of the `throw` and the column of the `Error` it throws (REQ-SCR-008, Q-243).
- [ ] AC4 A mapping with a disallowed import or a syntax error fails every case with the compile diagnostic, line and column, and runs nothing (REQ-SCR-001).
- [ ] AC5 Fixture values reach the mapping: route code, partners, envelope, `now`, code lists, counter start values and state entries are what `ctx` returns, and an invalid fixture (unknown key, wrong type, secret-named key) is rejected with the field path (Q-016, Q-227, REQ-CON-003).
- [ ] AC6 A case whose fixture expects `skip`, or `fail` with a code, passes when the mapping skips or fails that way, and fails otherwise (REQ-SCR-011, Q-227).
- [ ] AC7 A mapping returning two documents passes against an expected file holding both in order, and fails when their order differs (Q-227).
- [ ] AC8 An input that does not parse with the `from` grammar fails its case with the parse issues (code, node path, line or byte offset) in the diff (REQ-GRM-004).
- [ ] AC9 The same report run twice gives byte-identical JSON (REQ-SCR-009).
- [ ] AC10 `spur mapping test <dir>` exits 0 on a folder whose cases all pass, 1 when one fails (and prints its diff), 1 when the mapping does not compile, and 2 for a missing folder or a malformed `ctx.json`. `--json` prints a report that parses with the library's result schema (section 18 minimum "exit codes for CI").
- [ ] AC11 Part 2: a mapping that never sets a `usage: required` output field and reads a `not-used` input field gets one warning for each, with path and field; a mapping that does neither gets none (section 14).
- [ ] AC12 `packages/script-runtime` and `apps/cli` keep 80% lines and branches (section 17).

## Test plan
- Library tests in `packages/script-runtime/test/test-bench/` using the sample grammars (`edifact/ORDERS_D96A`, `json/acme_order_v1`) and a small mapping derived from the section 10 example, with fixture cases under `packages/test-fixtures/mappings/` (AC1 to AC9, AC11).
- CLI tests in `apps/cli/test/` running the command in-process and as a child process on fixture folders (AC10).
- Test names carry ids, for example `REQ-SCR-011 failing case carries a structural diff`.

## Out of scope
- The GraphQL resolvers `testMapping` and `publishMapping`, blob loading and publish blocking (WP-503).
- The Q-077 schema fields (`output`, `warnings`, download URLs): this package produces the data; serving it is a WP-503-area follow-up after the WP-511 CR.
- Running tests against a remote API from the CLI, and other CLI commands (`spur run` is WP-310; push and pull is WP-607).
- Grammar-generated types and type-checking mappings (WP-206).

## Size
Part 1 (library, fixture schema, diff, CLI; AC1 to AC10, AC12) is about 1,400 lines with tests and fits one session. Part 2 (usage warnings with read tracking; AC11) is a separate session on the same work package, started after part 1 merges.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
