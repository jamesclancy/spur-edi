# WP-314f: Holdout format 2: manifest, steps, captures and settle
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314
Requirements: CR-037 sections 1, 2, 3, 7, 15 and 16 (as approved); section 17 "Holdout scenarios"; `specs/holdout-format.md` (as amended by CR-037)

> **Blocked until CR-037 is approved.** Build to CR-037 as approved and to `specs/holdout-format.md` once the spec owner has amended it. If the approved text differs from what is below, the approved text wins.

## Goal
The runner reads format 2 manifests and runs their `steps` in order, while format 1 manifests run exactly as before. This package delivers the schema of every format 2 field and the step engine with the step kinds that need no new stack control: `drop`, `wait`, `capture`, and `settleSeconds`. The other step kinds and expectations (`action`, `console`, `fault`, `clock`, `housekeeping`, bindings, new observations, new compare fields) are parsed and validated here; until their own package lands, a scenario that uses one fails at setup with `<feature> is not supported by this runner yet`, so it never passes (CR-037 principles).

## Inputs
- CR-037 sections 1 (format version), 2 (layout), 3 (steps), 7 (captures and substitution), 15 (report) and 16 (choices), and the field tables of sections 4, 5, 8 to 14 for the schema.
- `tools/holdout-runner/src/manifest.ts` (`manifestSchema`, `loadScenario`, `insideFolder`, `checkReal`), `src/runner.ts` (`runScenario`, the drop loop and the polling loop), `src/checks.ts` (`matches`, `describeMatch`, symptoms), `src/compare/ignore.ts` (field address syntax), `src/report.ts`.

## Deliverables
- `manifestSchema` becomes a union on `format`: format 1 exactly as today (strict, unknown fields rejected), format 2 with every CR-037 field, strict, with the cross-field rules: `inbound` or `steps` but not both; unique step `id`s; a `wait.until` with exactly one expectation key and one entry; capture names unique and defined before use (by step order); tokens limited to the CR-037 lists; every path inside the scenario folder (real paths checked as today).
- Step engine in `src/steps.ts`: runs steps in order with `delaySeconds`, inside the time budget from the start of the first step; `drop` (any twin the target has), `wait` (polls the one expectation with the same checks as `expect`), `capture` (`outbound` + field, `artifact` + field; `drop` + field arrives with WP-314i), substitution of `{{capture:<name>}}` in drop bytes (UTF-8 only) and in `match` fields.
- `settleSeconds`: after every expectation holds and the tenant is idle, wait and check again.
- Symptoms `step <n> (<do>): ...`, the report's `step` field for a failed step, captured values shown as `(captured)` and never printed.
- A feature gate: one table in the runner lists which format 2 features this build implements; later packages flip their entries.

## Acceptance criteria
- [ ] AC1 Every synthetic format 1 scenario of `test/fixtures/` loads and runs with the same result and report as before (CR-037 compatibility).
- [ ] AC2 A format 1 manifest with a format 2 field, and a format 2 manifest with both `inbound` and `steps`, a duplicate step id, a capture used before it is defined, or an unknown token, are each rejected with exit code 2 and a message that names the field, not its value.
- [ ] AC3 A scenario whose second drop waits (`wait` on `expect.outbound`) for the first file's output runs the drop only after that file is on the outbound twin; a `wait` that does not hold fails with `step <n>: wait did not hold within <s> s` (CR-037 section 3).
- [ ] AC4 A capture of `ISA:13` from an outbound X12 file, substituted into a dropped 997 template, makes the dropped file carry exactly that value; a capture with no or two matching files fails the step; the report shows neither the value nor the template (CR-037 section 7).
- [ ] AC5 `settleSeconds`: an `expect.outbound` with no entries and an `expect.acks` entry with `count: 0` fail when a matching item appears during the settle period, and pass when none does (CR-037 section 3).
- [ ] AC6 A scenario that uses a step kind this build does not implement fails at setup with `<feature> is not supported by this runner yet` and never passes.
- [ ] AC7 Coverage of `tools/holdout-runner` stays at 80% lines and branches.

## Test plan
- Unit tests for the format 2 schema (valid and invalid fixtures per rule), the step engine with a fake target and fake clock, captures and substitution.
- One integration test (integration tag) with a synthetic format 2 scenario on `localdir` twins.

## Out of scope
- Bindings and tenant settings (WP-314g), new observations (WP-314h), HTTP options (WP-314i), compare fields (WP-314j), isolation (WP-314k), actions (WP-314l), journeys (WP-314m), faults (WP-314n), clock (WP-314o).
- Editing `specs/holdout-format.md` (the spec owner applies CR-037).

## Size
About 1,100 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
