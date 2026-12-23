# WP-314: Holdout runner
Phase: P3 · Packages: tools/holdout-runner (new) · Depends on: WP-310, WP-522
Requirements: section 1 rule 4; section 17 "Holdout scenarios", "Phase gates" (G3 to G6 thresholds), "Digital twins"; section 6 `tools/holdout-runner`; REQ-DB-006; REQ-API-009; Q-253

## Goal
`tools/holdout-runner` runs holdout scenarios against the local stack, and later against AWS staging. It reads scenarios from a path outside this repository, in the format of `specs/holdout-format.md`. For each scenario it does the following:
- applies the scenario's config bundle to a fresh tenant;
- drops the inbound files into the named twin channels;
- waits up to the time budget;
- checks the expected outbound files (byte or semantic compare), artifact states, acknowledgement states and error codes.

It then prints a pass-rate report per set, with overall and critical rates and whether the gate threshold is met. The report names failures by scenario and symptom only. The integrator uses the runner for holdout set A at Gate G3, and for sets B to D at later gates.

The builder never sees a scenario. Tests use synthetic scenarios written for this package in `tools/holdout-runner/test/fixtures/`, built from the sample grammars and the section 10 example mapping. They are not holdout scenarios.

## Inputs
- `specs/holdout-format.md` (approved by the spec owner, 2026-12-23): layout, manifest fields, compare rules, running and report. If the spec owner changes it before this package starts, build to the changed version.
- WP-522 bundle export, preview and apply (`previewConfigImport`, `applyConfigImport`), reached through the API; WP-518 uploads for the bundle file.
- WP-310 local stack (`pnpm dev`), local twins, the `localdir` and other channel types; WP-309 run and artifact model; the tracking store or the API's `artifact` and `artifacts` queries for state checks.
- `@spur/grammar` and `@spur/edi-core` for semantic compares (parse with the outbound leg's grammar, compare trees).
- Section 17 gate thresholds.

## Deliverables
- `tools/holdout-runner/` (new, `@spur/holdout-runner`, MIT, ESM, private), bin `spur-holdout`, argument parsing with `node:util` `parseArgs` (no new dependency):
  - `spur-holdout run --scenarios <path> [--set A] [--target local|aws] [--report <file>] [--concurrency <n>]`, with `SPUR_HOLDOUT_DIR` as the default path. The runner refuses a path inside its own checkout.
  - Manifest loading with a Zod schema of the format, rejecting paths that leave the scenario folder.
  - Per scenario:
    1. create a fresh tenant (local: through the dev seed helpers; aws: through the admin API);
    2. upload, preview and apply the bundle, and store the manifest's twin secrets in the SecretStore;
    3. drop inbound files into the twins in order with their delays;
    4. poll the expectations until all hold or the time budget passes.
  - Compare engine: byte compare, and semantic compare per editype following the format's ignore rules and `ignore` paths.
  - Report: text to stdout and JSON with `--report`, with per-set totals, overall and critical pass rates, and gate pass or fail. Failures name scenario and symptom only. Exit codes 0, 1 and 2 as the format defines.
- `--target aws` is a configuration of the same code paths (API endpoint, twin endpoints in staging). Proving it on staging is G6 work, not this package's.

## Acceptance criteria
- [ ] AC1 A synthetic set of three scenarios runs against `pnpm dev` and reports totals, pass rates overall and for `critical`, and gate status against the G3 threshold (100% critical, 95% overall) (section 17).
- [ ] AC2 A failing scenario is reported by name and symptom only. A test asserts that no payload bytes, expected values or field values from the scenario's files appear in the text or JSON report (section 17 reporting rule).
- [ ] AC3 `semantic` compare passes an X12 and an EDIFACT output that differ only in control numbers and envelope dates, and fails on a changed body value. `byte` compare fails on any difference (format compare rules).
- [ ] AC3a A scenario fails when an outbound file is delivered twice, when a file appears that neither `expect.outbound` nor `expect.extraOutbound` covers, and when two interchanges to one receiver share a control number (format "Outbound checks").
- [ ] AC4 A scenario whose expectations do not hold within `timeBudgetSeconds` fails with a time-budget symptom (section 17 time budget).
- [ ] AC5 Artifact, acknowledgement and error-code expectations are checked by match fields and `count` (section 17 expected results).
- [ ] AC6 Each scenario runs in its own tenant, and the bundle's configuration is applied before any drop (section 17 config bundle, REQ-API-009).
- [ ] AC7 A scenario path inside the repository, a manifest with an unknown field, and a path that escapes the scenario folder are each rejected with exit code 2.
- [ ] AC8 Exit code 0 when every chosen set meets its threshold, and 1 otherwise.
- [ ] AC9 `tools/holdout-runner` keeps 80% lines and branches (section 17).

## Test plan
- Unit tests for manifest parsing, compare rules and the report in `tools/holdout-runner/test/`.
- One integration test in the CI integration job that runs the synthetic set against the local stack (AC1, AC4 to AC6).

## Out of scope
- Writing holdout scenarios (integrator and humans only, in `spur-holdout`).
- Running sets B to D, and the AWS staging run (later gates).
- Changing the format file: the spec owner owns it. Raise a question if it is unclear.

## Size
About 1,400 lines with tests. If it runs over, split the semantic compare (AC3) into WP-314b.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
