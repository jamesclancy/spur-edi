# Gate G2 report: scripting

Prepared by: Integrator station · Date: 2026-12-23 · Commit: `ab22f3d` (origin/main, after #155); branch rebased onto `20e690f` (#152)
Spec refs: section 17 "Phase gates" and "Test layers" (G2 row as amended on 2026-12-23 in #156), section 18 P2 (WP-201 to WP-207) and WP-610, section 10 REQ-SCR-011, REQ-SCR-014 and REQ-SCR-015, Q-229, Q-251

The gatekeeper decides. You approve Gate G2 by merging this PR.

Every run below was made on `ab22f3d`, on a shared machine with other agents running beside it (load average 7 to 11 on 16 cores).

## Recommendation: GO

All three G2 conditions, as amended in #156, are met:

- All four WP-207 sample mappings pass through the test bench and through `spur mapping test`, and their outputs are byte-identical across two runs.
- The sandbox escape suite reports 100% contained: 63 cases over the 8 REQ-SCR-015 categories. The 52 sandbox tests, 23 sandbox conformance tests and 18 `ScriptRuntime` contract tests also pass.
- The REQ-SCR-014 benchmark has been run and reported in `docs/benchmarks/scripts.md`.

The third condition needs care. It is met as reworded, and only as reworded. The committed run is a local x64 run, marked "not G2 evidence", and it **misses** the 300 ms p95 budget (p95 367.4 ms, p50 185.9 ms). Before #156, G2 also required the budget decision (D-05). #156 moved that decision and the arm64 Lambda run to P6 in WP-610 (Q-251). Approving G2 accepts that:

- P3 builds the engine on the QuickJS runtime without knowing whether it meets REQ-SCR-014 on Lambda.
- If WP-610 misses the budget, the spec's answer is the isolated-vm adapter behind `ScriptRuntime` (ADR-004). That is an adapter change, not a contract change, but its speed is unmeasured.

I don't think this should block P3. The engine depends on the `ScriptRuntime` port, not on QuickJS, and WP-610 already holds the fallback. The gatekeeper should still approve G2 knowing this risk is carried forward.

## Pass conditions (section 17, G2)

| Condition | Status | Evidence |
| --- | --- | --- |
| Sample mappings pass | **Met** | `packages/test-fixtures/mappings/samples/` (WP-207, #153) has four samples with 10 cases in all: <br>- `csv-orders-to-edifact`: 2 <br>- `edifact-orders-to-json`: 3 <br>- `orders-skip-and-fail`: 3 <br>- `x12-demo-to-xml`: 2 <br>`apps/cli/test/samples.test.ts`: 5 of 5 pass. `REQ-SCR-011 AC5 spur mapping test exits 0 on <sample>` passes for each of the four, plus `Gate G2 AC5 there are sample folders to run`. <br>`packages/script-runtime/test/test-bench/samples.test.ts`: 5 of 5 pass. `REQ-SCR-011 AC5 AC6 <sample>: every case passes, twice, with byte-identical outputs` passes for each of the four (REQ-SCR-009), plus `Gate G2 AC5 the four samples named in WP-207 are present`. |
| Sandbox suite 100% | **Met** | **Escape suite**, `packages/script-runtime/test/escape/`: 63 of 63 contained. Each case runs on its own session, and afterwards the same session must run a normal mapping correctly (WP-207 AC3). Each file also asserts at least three cases per category, all contained, within its time budget (AC1, AC4). Cases per category: <br>- prototype tricks: 7 <br>- `Function` constructor: 5 <br>- forged results: 6 <br>- infinite loops: 10 <br>- memory bombs: 7 <br>- huge strings: 9 <br>- deep recursion: 7 <br>- bridge flooding: 12 <br>**Sandbox tests**, `test/sandbox/`: 52 of 52 pass. <br>- host: 11 <br>- worker: 8 <br>- worker failures: 7 <br>- SDK runtime: 9 <br>- bridge values: 6 <br>- bridge: 5 <br>- reads: 4 <br>- memory history: 2 <br>**Sandbox conformance**, `test/conformance/sandbox.test.ts`: 23 of 23. The SDK behaves the same in Node and in the sandbox. <br>**Contract**, `test/contract.test.ts` (`REQ-ARC-003 ScriptRuntime contract: quickjs`): 18 of 18, both in `test` and in `test:contract`. This includes timeout, memory, recursion, limits, no host globals and contained `require` escapes. <br>All 300 `@spur/script-runtime` tests pass. The escape suite runs in `pnpm verify` on every PR (AC4). <br>No timing test failed under load in my runs. See WP-610 below for the load-stability follow-up. |
| REQ-SCR-014 benchmark run and reported (D-05 moves to P6 in WP-610; Q-251) | **Met (as amended); budget missed locally** | `docs/benchmarks/scripts.md` (WP-207, #155), from `pnpm bench:scripts` on 2026-12-23. <br>- **Machine:** x64 AMD Ryzen 7 7735HS, 16 cores, Node 24.22.3, child process capped at 1,024 MiB, peak RSS 295 MiB. The load average during the run was 7.2 to 27. <br>- **Marked "Not G2 evidence"**, as AC8 and AC11 require for a non-arm64 run. <br>- **Section 10 example**, warm `session.run` of a 1,000-line ORDERS D96A to JSON mapping, 50 runs: p50 185.9 ms, p95 **367.4 ms**, max 422.2 ms. The budget is a p95 under 300 ms (Q-229), so the report reads "Missed". <br>- **Where the time goes:** estimated per phase from the p50s, path lookups take about 66 ms and tree writes about 82 ms of the 186 ms p50. Bootstrap and thread hops take 17 ms. Session open takes 59 ms, once per session. <br>- `@spur/script-bench`: 19 tests pass, including the AC8 test of an accepted and a rejected run, the AC9 Lambda handler shape and the AC10 deterministic generator. <br>The arm64 Lambda run, the D-05 decision and the isolated-vm fallback, if needed, are WP-610 (P6). |

## Automated checks on this commit

| Check | Result |
| --- | --- |
| `pnpm verify`: typecheck, lint, test, test:contract, build, license gate, repo checks | Passed. 83 of 83 tasks (80 of them from the turbo cache). License gate: 786 package versions. Repo checks passed: package.json files, markers, ADRs, verify pipeline, CI workflow, EDI arithmetic. |
| `turbo run typecheck test test:contract --force --concurrency=4`, a fresh run with no cache | Passed. 77 of 77 tasks in 2 min 10 s. 4,743 tests passed, 174 of them contract tests. 14 skipped in `@spur/channels`. P2 packages: <br>- script-runtime: 300, plus 18 contract tests <br>- mapping-sdk: 71, plus 2 contract tests <br>- cli: 24 <br>- script-bench: 19 <br>- grammar: 277, plus 6 contract tests <br>- adapters-local: 188, plus 141 contract tests |
| Contract checks | Passed. <br>- GraphQL schema contract (`@spur/graphql`): "Schema contract checks passed." <br>- Mapping SDK API report: 2 <br>- Grammar schema: 6 <br>- `ScriptRuntime` contract (quickjs): 18 <br>- Port contract suites (`@spur/adapters-local`): 141 <br>- Config snapshot: 5 <br>- D96A pack: 2 |
| `turbo run test:int --force --concurrency=4` with Testcontainers on rootless Podman | Passed. 23 of 23 tasks in 4 min 25 s. 459 tests passed, 3 skipped: <br>- db: 153 <br>- adapters-aws: 97 <br>- channels: 86 (3 skipped) <br>- api: 85 <br>- config-compiler: 26 <br>- stack-health: 5 <br>- partner-simulator: 5 <br>- load-generator: 2 <br>The first attempt stopped in `@spur/stack-health` because this machine's Docker socket refused the connection. With `DOCKER_HOST` pointed at the Podman socket (see `docker/README.md`), the rerun passed. That was a host setup problem, not a test failure. |
| CI on `main` | `51029f0` (#158): success (run 51349817896). `593c580` (#157) and `c4cad03` (#156): success. `745c0a3` (#153): cancelled when the next merge landed. `ab22f3d` (#155): success (run 51351187284). |

### Flakes seen

- None in my runs. No package needed a rerun.
- The WP-207 reviewers saw two load-related issues, now tracked in WP-610:
  - Escape cases with a 200 ms CPU budget time out under heavy load.
  - One sighting of "The script host sent no reply to a bridge call". A reviewer thinks this is a real race in the worker's reply wait, not only a slow machine.

## Coverage per package

Thresholds from section 17: grammar and edi-core need 90% lines and branches, and all other packages need 80%. `vitest.shared.ts` enforces each threshold on lines, branches, functions and statements, so a package below its threshold fails its `test` task. The figures come from the fresh `--force` run on `ab22f3d`. P2 packages are first.

| Package | Threshold | Lines | Branches | Functions | Statements | Result |
| --- | --- | --- | --- | --- | --- | --- |
| **script-runtime** (P2) | 80 | 99.00% | 94.58% | 96.92% | 98.88% | Pass |
| **mapping-sdk** (P2) | 80 | 99.57% | 97.61% | 100% | 99.10% | Pass |
| **apps/cli** (P2) | 80 | 98.94% | 91.17% | 100% | 99.07% | Pass |
| **tools/script-bench** (P2) | 80 | 96.59% | 82.89% | 84.09% | 95.54% | Pass |
| **edi-core** | 90 | 99.70% | 95.78% | 100% | 99.32% | Pass |
| **grammar** | 90 | 100% | 95.23% | 100% | 99.76% | Pass |
| test-fixtures | 80 | 98.86% | 97.01% | 100% | 99.01% | Pass |
| domain | 80 | 100% | 97.14% | 100% | 100% | Pass |
| ports | 80 | 100% | 100% | 100% | 100% | Pass |
| db | 80 | 92.24% | 84.79% | 90.09% | 92.26% | Pass |
| graphql | 80 | 97.52% | 85.60% | 95.73% | 95.52% | Pass |
| search | 80 | 100% | 99.18% | 100% | 100% | Pass |
| tracking | 80 | 96.71% | 92.14% | 94.78% | 96.65% | Pass |
| config-compiler | 80 | 98.43% | 94.61% | 96.93% | 98.31% | Pass |
| adapters-local | 80 | 98.21% | 94.75% | 97.76% | 97.68% | Pass |
| adapters-aws | 80 | 99.29% | 95.03% | 100% | 97.57% | Pass |
| channels | 80 | 94.18% | 87.97% | 89.32% | 92.48% | Pass |
| ui | 80 | 96.56% | 87.10% | 97.12% | 95.03% | Pass |
| apps/api | 80 | 91.30% | 84.08% | 88.65% | 90.38% | Pass |
| apps/web | 80 | 96.81% | 85.91% | 97.05% | 95.00% | Pass |
| tools/codec-bench | 80 | 99.21% | 92.17% | 98.03% | 98.58% | Pass |
| tools/edifact-importer | 80 | 99.58% | 93.80% | 100% | 99.16% | Pass |
| tools/repo-checks | 80 | 98.89% | 87.58% | 96.07% | 96.76% | Pass |
| tools/stack-health | 80 | 99.42% | 89.74% | 94.93% | 98.45% | Pass |
| tools/load-generator | 80 | 93.10% | 95.38% | 80.39% | 91.41% | Pass |
| tools/partner-simulator | 80 | 96.40% | 93.04% | 90.14% | 95.77% | Pass |
| grammar-packs | n/a | n/a | n/a | n/a | n/a | Coverage turned off: generated pack, no source (45 tests and 2 contract tests pass) |

Packages close to their threshold:

- tools/script-bench (P2): branches 82.89% and functions 84.09% against 80%. WP-207 AC12 asks for 80% lines and branches.
- tools/load-generator: functions 80.39% against 80%, unchanged since G1.
- apps/api and db: branches 84.08% and 84.79% against 80%, unchanged since G1.

## Holdout results

None. G2 uses no holdout set; holdout sets start at G3.

## Open change requests

None. All seven CRs in `specs/cr/` are approved and applied:

| CR | Subject | Applied by |
| --- | --- | --- |
| CR-001 | `StatsResult` counts by error code | Before G1 |
| CR-020 | `MappingVersion.mapping` | Before G1 |
| CR-024 | Query that lists partner groups | WP-530 (#151), since G1 |
| CR-025 | `presignPut` takes `meta` | Before G1 |
| CR-026 | `MAPPING_LIMIT` script error code | WP-526 (#114) |
| CR-027 | Studio reads test-case files, produced output and usage warnings | WP-525 (#117) |
| CR-028 | X12 transaction set id and version in the grammar schema | WP-120 (#144) |

The P3 plan (#159) raises Q-255: two change requests promised before P3 (from Q-025 and Q-232) have not been raised yet.

## Open questions

Eight are open on `main`. Each has a conservative reading or records that none is needed yet. None bears on G2. Questions answered during P2 include Q-245, Q-248, Q-249 and Q-251 (deferred to WP-610), plus Q-210, Q-214 and Q-218 (implemented by WP-119 and WP-120, or decided for P3).

| Question | Subject | Needed by |
| --- | --- | --- |
| Q-252 | `stackBytes` at `MAX_STACK_BYTES` (8 MB) fails at bootstrap with `INTERNAL`; 1, 2 and 4 MB work | Before tenants can set `stackBytes`. No code reading taken; options are to lower the max, fix 8 MB or refuse it at `open` with `CONFIG_INVALID`. |
| Q-212 | Element ids repeated in one segment or composite (`<id>_<n>`) | Before mappings address D96A fields by id in production (P3) |
| Q-209 | A leading U+FEFF in CSV and fixed-width output | P3, low risk |
| Q-211 | D.96A download URL, source of UNH/UNT/UNS, import command name | Any time |
| Q-147 | Config screens for Operators and Viewers | P5 |
| Q-213 | Admin API details | P5 |
| Q-215 | Bundle codes and export scope | P5 |
| Q-217 | Config import details | P5 |

Q-253 to Q-258 exist only on the P3 plan branch (`plan-p3`, #159), not on `main`. They are open and belong to P3:

- Q-253: no work package builds `tools/holdout-runner`, and the holdout scenario format is not defined. This bears on G3.
- Q-254: where the receive stage reads the size cap and the duplicate policy and window.
- Q-255: two change requests promised before P3 have not been raised.
- Q-256: what an `ingest` job names, and how one poll fans out.
- Q-257: how housekeeping finds lost job sends, and what the daily retention check does.
- Q-258: acknowledgement definitions, and how a rejected acknowledgement reaches the Errors queue.

## Decisions due at G2

None remain. D-05 (the script runtime budget decision, ADR-004) was due at G2 and moved to WP-610 in P6 by #156 (Q-251). ADR-004 stays as it is until then.

## Work packages and open PRs

All seven planned P2 work packages are merged, plus WP-529 (added in #125). WP-119 and WP-120, P1 follow-ups from the G1 decisions, also merged during P2.

| Work package | PR |
| --- | --- |
| WP-201 | #110 |
| WP-202 | #118, #119 (adapters-local wiring); review follow-ups recorded in #123 |
| WP-203 | #126, #127, with test fix #133 |
| WP-204 | #135 |
| WP-205 | #139, #140, #149 |
| WP-206 | #111 |
| WP-207 | #153 (escape suite and samples), #155 (benchmark) |
| WP-529 | #134, with timing test fix #147 |
| WP-119 | #143 (Q-210) |
| WP-120 | #144 (Q-214, CR-028) |

P5 and P4 work also merged during P2: WP-511 and WP-528 (mapping studio), WP-523, WP-524, WP-525, WP-526, WP-527, WP-530, WP-507, WP-509 and WP-403.

Open PRs that are not merged, apart from this one:

- **#159** `docs(specs): add phase p3 work packages`: the P3 plan, waiting for the spec owner. It carries Q-253 to Q-258.
- **#154** `feat(api): add mapping and test bench resolvers (WP-503)`: open, labelled `factory:approved`. WP-503 is P5 work and does not bear on G2.

WP-503's first part, **#152** (grammar and code list resolvers), merged as `20e690f` after the runs above were made. It touches `apps/api` only. This report's branch is rebased onto `20e690f`, so this PR's CI runs `pnpm verify` with #152 included.

## Follow-ups

None blocks G2.

1. **WP-610 (P6): REQ-SCR-014 on Lambda and D-05.** Run `tools/script-bench` on a 1,024 MB arm64 Lambda, commit the report and decide D-05. If the run misses, the isolated-vm adapter must pass the escape suite and the benchmark. The local run misses by about 22% at p95. Most of the time is path lookups and tree writes in interpreted JavaScript.
2. **WP-610 (P6): sandbox load stability.**
   - Escape cases with a 200 ms CPU budget time out under heavy load.
   - One sighting of "The script host sent no reply to a bridge call". A reviewer thinks this is a real race in the worker's reply wait. It should get a failing test and a fix, not only a longer timeout.
3. **Memory-restore cost grows with heap size.** Restoring the sandbox heap after a run costs more as the heap grows. This is worth measuring alongside the WP-610 benchmark.
4. **The memory-cap flag is cleared by a later successful grow.** A later successful heap grow clears the flag that records a hit on the memory cap. It needs a failing test and a fix.
5. **Q-252:** an 8 MB `stackBytes` fails at bootstrap (above).
6. **Mapping studio, WP-511 and WP-528 follow-up:** the studio treats a `saveMappingDraft` that returns a mapping plus errors as "not saved".
7. **Duplicate mapping codes:** concurrent mapping creates can duplicate a code, because the `mapping` table has no unique `(tenant_id, code)` constraint. Fixing it needs a CR against `packages/db/schema` (a frozen contract).
8. From G1: check the nightly property workflow stays green, and rerun the codec benchmark on Lambda at G6 (Q-032).

## Sources consulted

- `AGENTS.md`
- Spec sections 10, 17 and 18 (G2 row and WP-610 as amended in #156 and #158)
- `specs/wp/WP-207`, `specs/cr/`, `specs/questions/` (Q-251, Q-252 and the open list), Q-253 to Q-258 on `plan-p3`
- `specs/gates/G1-report.md`
- `docs/benchmarks/scripts.md`
- `packages/script-runtime/test/escape/harness.ts`, `packages/test-fixtures/mappings/samples/`
- Output of `pnpm verify`, `turbo run typecheck test test:contract --force` and `turbo run test:int --force`
- `git log`, `gh pr list` and `gh run list` for this repository
