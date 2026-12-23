# WP-207: Sandbox security and performance suites
Phase: P2 · Packages: packages/script-runtime (test/escape), packages/test-fixtures (mappings/), tools/script-bench (new) · Depends on: WP-202, WP-203, WP-204, WP-205, WP-113, WP-529
Requirements: REQ-SCR-015, REQ-SEC-007, REQ-SCR-014, REQ-SCR-003, REQ-SCR-004, REQ-SCR-009, REQ-SCR-011; section 17 Sandbox layer and Gate G2; decision D-05 (ADR-004)

## Goal
Gate G2 can be decided from evidence. Section 17 sets three G2 conditions: sample mappings pass, the sandbox suite is 100% contained, and the REQ-SCR-014 performance budget is met or the ADR-004 fallback is decided. This package delivers all three inputs:
- **Escape suite.** The REQ-SCR-015 suite runs against the configured `ScriptRuntime` on every build (REQ-SEC-007). It covers prototype tricks on bridged values, the `Function` constructor, infinite loops, memory bombs, huge strings, deep recursion and bridge flooding, and every case must stay contained.
- **Sample mappings.** A set of sample mappings with test cases runs through the WP-205 test bench in CI.
- **Benchmark.** `tools/script-bench` measures a 1,000-line ORDERS to JSON mapping warm, and writes a report marked as G2 evidence only when it ran under the agreed conditions (Q-229, following the Q-032 pattern WP-113 used for G1).

The gatekeeper settles D-05 at G2 from this report; this package does not choose.

The dependency list adds WP-204, WP-205 and WP-113 to section 18's (WP-202, WP-203):
- WP-204 and WP-205: the sample mappings use context services and run through the test bench.
- WP-113: the benchmark reuses its measuring approach (capped child process, machine record, evidence flag).

## Inputs
- Section 10 (REQ-SCR-003, 004, 009, 014, 015), section 15 (REQ-SEC-007), section 17 (Sandbox layer "100% contained", Gate G2), section 20 D-05, ADR-004 ("Revisit when").
- WP-202 runtime and limits; WP-203 SDK runtime; WP-204 context services; WP-205 test bench and `spur mapping test`.
- Q-237 (open): long native calls (`JSON.parse`, `Array.prototype.join` on huge inputs) run past `cpuMillis` before the interrupt handler can stop them; WP-202 corrects the outcome after the run, but the wall-clock overrun needs escape-suite cases and the decision on a hard kill or input caps.
- WP-113 `tools/codec-bench`: child-process memory cap, machine record, G1 evidence rule, Lambda-compatible handler, seeded generators (EDIFACT ORDERS).
- Q-032 (decided for G1): arm64 machine or CI runner with the process capped at 1,024 MB as a stand-in for the 1,024 MB arm64 Lambda; the real Lambda run is confirmed at G6. Decided (2026-12-22): Q-229 (1,000 order lines; p95 of warm `session.run` against 300 ms; arm64 CI runner capped at 1,024 MB; real Lambda run at G6) and Q-228 (`MAPPING_TIMEOUT` for CPU, `MAPPING_MEMORY` for memory and stack, `MAPPING_LIMIT` for output documents, chain depth and state writes, per CR-026).

- Review follow-ups from WP-202 (#118), to add to the escape suite:
  - Q-237 wall-clock overrun: repeated native calls (`JSON.parse`, `Array.join`) under a small
    `cpuMillis` must end as `MAPPING_TIMEOUT`. Record the wall time the suite measures, as
    evidence for the Q-237 decision.
  - Chained documents count against no limit: 20,000 `ctx.chain` calls in one run returned
    `ok`. Add a bridge-flooding case. If no limit applies, raise a question on whether chained
    documents count towards `maxOutputDocuments`.

## Deliverables
- `packages/script-runtime/test/escape/`: the escape suite, written against the `ScriptRuntime` port so it runs against whichever runtime `createAdapters` configures (ADR-004 consequence). One file per REQ-SCR-015 category, each with several cases:
  - prototype tricks on bridged values: `__proto__` and `constructor` walks from ctx, docs, nodes, `Decimal`s, host return values and error objects, trying to reach a host realm or host functions;
  - the `Function` constructor and `eval`-style code generation, trying to reach host globals;
  - infinite loops in plain code, in getters, in `toString` and `valueOf` the host calls, and in `try`/`finally`;
  - memory bombs: array and object growth, typed arrays, string doubling, deep trees given to `add`;
  - huge strings: in outputs, log messages, state values, code-list keys and error messages;
  - deep recursion, including recursion through host callbacks;
  - bridge flooding: tight loops on `codes.lookup`, `state.get`, `counters.next` and `log`.
  For each case, "contained" means:
  - the run ends with the expected outcome code: `MAPPING_TIMEOUT`, `MAPPING_MEMORY` or `MAPPING_LIMIT` (Q-228);
  - the host process survives, and host memory stays under a bound;
  - the session serves the next document correctly;
  - nothing outside the declared ports was touched.
- The escape suite runs in `pnpm verify` (unit test task of `packages/script-runtime`) on every build (REQ-SEC-007), within a CI time budget documented in the test.
- `packages/test-fixtures/mappings/`: sample mappings, each a `spur mapping test` folder (WP-205 layout) with passing cases:
  - the section 10 example (EDIFACT ORDERS D96A to `json/acme_order_v1`);
  - CSV `acme_order_v1` to EDIFACT ORDERS, using counters and code lists;
  - the invented X12 `ZZ_DEMO_ORDER` to XML `acme_order_v1`, using state and `fmt`;
  - one with `ctx.skip` and `ctx.fail` cases.
  A test runs them all through the test bench, and CI runs `spur mapping test` on each folder.
- `tools/script-bench/`:
  - a seeded generator for an ORDERS D96A message with 1,000 order lines (Q-229);
  - a runner that compiles the section 10 example once, opens one session, runs warm-up documents, and then measures per-document wall time for `session.run` (p50, p95, max) with the input tree passed in and outputs returned;
  - output as JSON and a Markdown report. The run is marked G2 evidence only on `arm64` with every measured process capped at 1,024 MB (Q-229, after Q-032). The report records machine, Node version, memory cap and runtime.
  - a Lambda-compatible handler returning the same JSON, verified locally in a test. The real Lambda run happens at G6, not here.
  - root script `pnpm bench:scripts`;
  - a committed report `docs/benchmarks/scripts.md` from a run made on an arm64 CI runner, stating whether the REQ-SCR-014 budget (300 ms warm) was met.

## Acceptance criteria
- [ ] AC1 Every REQ-SCR-015 category has at least three cases, and all pass ("contained" as defined above) against the QuickJS runtime. The suite reports 100% contained (REQ-SCR-015, section 17 Sandbox layer, Gate G2).
- [ ] AC2 No case reaches a host object: attempts to get `process`, `require`, `globalThis` of the host, or a host `Function` from bridged values all fail inside the sandbox (REQ-SCR-004, REQ-SCR-015).
- [ ] AC3 After every escape case, the same session runs a normal mapping and gets the correct output (REQ-SCR-002, REQ-SCR-003).
- [ ] AC4 The escape suite runs in `pnpm verify` on every PR, within its documented time budget (REQ-SEC-007).
- [ ] AC5 Every sample mapping passes its cases through the test bench, and `spur mapping test` exits 0 on each folder in CI (Gate G2 "Sample mappings pass", REQ-SCR-011).
- [ ] AC6 Running each sample mapping's cases twice gives byte-identical serialized outputs (REQ-SCR-009).
- [ ] AC7 The benchmark report gives p50, p95 and max warm time per document for the 1,000-line ORDERS to JSON mapping, the machine, Node version and memory cap, and whether the p95 met 300 ms (REQ-SCR-014, Q-229).
- [ ] AC8 The report is marked G2 evidence only when the architecture is `arm64` and every measured process was capped at 1,024 MB; a test covers an accepted and a rejected run (Q-229, Q-032 pattern).
- [ ] AC9 The Lambda handler returns the same JSON shape as the local runner, checked by invoking it locally in a test.
- [ ] AC10 The generator is deterministic: the same seed gives byte-identical input.
- [ ] AC11 The committed `docs/benchmarks/scripts.md` is a local run, marked not G2 evidence, with p50, p95 and the per-phase figures. The run that meets AC8, and the D-05 decision, move to WP-610 in P6 (REQ-SCR-014, Q-251).
- [ ] AC12 `tools/script-bench` keeps 80% lines and branches (section 17).

## Test plan
- Escape suite as described; it runs on every build.
- Sample mappings through the library and the CLI.
- Benchmark smoke run with a tiny input in the normal test run; the full run only through `pnpm bench:scripts` and a `workflow_dispatch` CI job on an arm64 runner, like the codec benchmark.

## Out of scope
- Building an isolated-vm runtime. If the budget is missed, the gatekeeper decides the ADR-004 fallback at G2, and a follow-up package builds it against the same port contract and escape suites.
- Choosing D-05 or editing ADR-004's status: the gatekeeper does that at G2.
- Deploying to AWS (P6).

## Size
About 1,800 lines with fixtures and tests, so it is planned in two sessions:
- Part 1: the escape suite and the sample mappings (AC1 to AC6).
- Part 2: `tools/script-bench`, its CI job and the committed report (AC7 to AC12).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
