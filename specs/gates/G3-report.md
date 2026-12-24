# Gate G3 report: engine

Prepared by: Integrator station · Date: 2026-12-24 · Commit: `d910d4b` (origin/main, after #246)
Spec refs: section 17 "Phase gates", "Test layers" and "Holdout scenarios"; section 18 P3 (WP-301 to WP-317); `specs/holdout-format.md`; Q-253

The gatekeeper decides. You approve Gate G3 by merging this PR.

Every run below was made on `d910d4b`, on a shared machine with other agents running beside it.

## Recommendation: GO

The one G3 condition is met: holdout set A passed 100% of its critical scenarios and 100% overall, against thresholds of 100% and 95%. All 32 P3 work packages are merged. `pnpm verify` and the integration suite pass on this commit, and every package meets its coverage threshold.

Approving G3 also accepts what set A did not test. The holdout format (version 1) cannot inject faults, control the clock, compare merged files in any order, compare XML, CSV or fixed-width output semantically, or assert that something did *not* happen (no acknowledgement, no event, an HTTP status). So set A shows the engine's normal paths on the local stack. It does not show retries, crash recovery or deadlines. Those are covered only by builder-written unit and integration tests (see "Holdout results"). The spec owner has already asked for a proposed format extension. I don't think this should block G3, because the gate condition is written in terms of set A, and set A met it. But the extension should land before G4 and G5 rely on the same format.

## Pass conditions (section 17, G3)

| Condition | Status | Evidence |
| --- | --- | --- |
| Holdout set A: 100% critical | **Met** | 22 of 22 critical scenarios passed (100%). |
| Holdout set A: 95% overall | **Met** | 33 of 33 scenarios passed (100%). |

The run: `spur-holdout run --set A --target local` against `main` on 2026-12-24, made by a separate session (section 17: builders never see scenarios). All 33 scenarios passed format validation. Set A ran in four parts, one scenario at a time per queue service, and the figures above combine the four parts. The scenario contents are held outside this repository, and this report does not quote them.

## Automated checks on this commit

| Check | Result |
| --- | --- |
| `pnpm verify`: typecheck, lint, test, test:contract, build, license gate, repo checks | Passed. 92 of 92 tasks in 4 min 18 s, 9 from the turbo cache (the `ui`, `repo-checks`, `load-generator` and `stack-health` tasks, whose inputs are unchanged). 6,037 unit tests passed, 27 skipped in `@spur/channels`. License gate: 789 package versions. Repo checks passed: package.json files, markers, ADRs, verify pipeline, CI workflow, EDI arithmetic. |
| Unit tests in P3 packages | engine: 769 <br>worker: 74 <br>indexer: 7 <br>holdout-runner: 55 <br>adapters-aws: 79 (WP-313) <br>tracking: 46 (WP-315) |
| Contract checks | Passed, 215 tests plus the GraphQL check. <br>- GraphQL schema contract (`@spur/graphql`): "Schema contract checks passed." <br>- Port contract suites (`@spur/adapters-local`): 182 <br>- `ScriptRuntime` contract (quickjs): 18 <br>- Grammar schema: 6 <br>- Config snapshot: 5 <br>- Mapping SDK API report: 2 <br>- D96A pack: 2 |
| `turbo run test:int --force --concurrency=4` with Testcontainers on rootless Podman (`DOCKER_HOST` set to the Podman socket, `TESTCONTAINERS_RYUK_DISABLED=true`) | Passed. 28 of 28 tasks in 5 min 2 s, none cached. 712 tests passed, 4 skipped: <br>- api: 223 <br>- adapters-aws: 192 (S3 and SQS adapters against the local S3 server and ElasticMQ, WP-313) <br>- db: 155 <br>- channels: 98 (4 skipped) <br>- config-compiler: 27 <br>- partner-simulator: 5 <br>- stack-health: 5 <br>- worker: 4 <br>- load-generator: 2 <br>- holdout-runner: 1 |
| CI on `main` | Success on the last eight merges, `d22d001` (#242) to `d910d4b` (#246, run 51640364620). |

### Flakes seen

None. No task needed a rerun in either run.

## Coverage per package

Thresholds from section 17: grammar and edi-core need 90% lines and branches, and all other packages need 80%. `vitest.shared.ts` enforces each threshold on lines, branches, functions and statements, so a package below its threshold fails its `test` task. The figures come from the `pnpm verify` run on `d910d4b`; the four cached packages had their coverage summaries restored from the cache. P3 packages are listed first.

| Package | Threshold | Lines | Branches | Functions | Statements | Result |
| --- | --- | --- | --- | --- | --- | --- |
| **engine** (P3) | 80 | 97.33% | 85.98% | 97.65% | 95.96% | Pass |
| **apps/worker** (P3) | 80 | 89.79% | 84.21% | 94.44% | 89.93% | Pass |
| **apps/indexer** (P3) | 80 | 100% | 83.33% | 100% | 100% | Pass |
| **tools/holdout-runner** (P3) | 80 | 96.29% | 94.31% | 90.53% | 95.55% | Pass |
| **adapters-aws** (P3, WP-313) | 80 | 95.98% | 87.70% | 97.56% | 94.94% | Pass |
| **tracking** (P3, WP-315) | 80 | 98.86% | 96.33% | 97.14% | 98.70% | Pass |
| edi-core | 90 | 99.70% | 95.75% | 100% | 99.33% | Pass |
| grammar | 90 | 100% | 95.23% | 100% | 99.76% | Pass |
| script-runtime | 80 | 98.98% | 94.38% | 96.96% | 98.77% | Pass |
| mapping-sdk | 80 | 99.57% | 97.61% | 100% | 99.10% | Pass |
| test-fixtures | 80 | 98.86% | 97.01% | 100% | 99.01% | Pass |
| domain | 80 | 100% | 97.14% | 100% | 100% | Pass |
| ports | 80 | 100% | 100% | 100% | 100% | Pass |
| db | 80 | 92.07% | 84.30% | 93.10% | 92.58% | Pass |
| graphql | 80 | 96.09% | 80.96% | 96.32% | 93.55% | Pass |
| search | 80 | 99.25% | 92.96% | 97.10% | 99.09% | Pass |
| config-compiler | 80 | 98.43% | 94.73% | 96.93% | 98.31% | Pass |
| adapters-local | 80 | 98.26% | 95.07% | 97.79% | 97.77% | Pass |
| channels | 80 | 94.83% | 88.05% | 90.66% | 93.01% | Pass |
| ui | 80 | 96.56% | 87.10% | 97.12% | 95.03% | Pass |
| apps/api | 80 | 94.90% | 86.56% | 93.13% | 93.18% | Pass |
| apps/cli | 80 | 98.26% | 91.70% | 92.98% | 98.49% | Pass |
| apps/web | 80 | 96.54% | 86.70% | 97.05% | 95.02% | Pass |
| tools/codec-bench | 80 | 99.21% | 92.17% | 98.03% | 98.58% | Pass |
| tools/edifact-importer | 80 | 99.58% | 93.80% | 100% | 99.16% | Pass |
| tools/repo-checks | 80 | 96.45% | 86.11% | 93.20% | 94.53% | Pass |
| tools/stack-health | 80 | 99.42% | 89.74% | 94.93% | 98.45% | Pass |
| tools/load-generator | 80 | 93.10% | 95.38% | 80.39% | 91.41% | Pass |
| tools/partner-simulator | 80 | 96.40% | 93.25% | 90.14% | 95.77% | Pass |
| tools/script-bench | 80 | 96.59% | 82.89% | 84.09% | 95.54% | Pass |
| grammar-packs | n/a | n/a | n/a | n/a | n/a | Coverage turned off: generated pack, no source (51 tests and 2 contract tests pass) |

Packages close to their threshold:

- graphql: branches 80.96% against 80% (85.60% at G2).
- tools/load-generator: functions 80.39% against 80%, unchanged since G1.
- tools/script-bench: branches 82.89%, unchanged since G2.
- apps/indexer (P3): branches 83.33%, a small package (7 tests), so a few branches move the figure a lot.

## Holdout results

| Set | Target | Scenarios | Critical | Standard | Passed | Overall | Critical rate | Threshold (G3) | Meets |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A (engine) | local | 33 | 22 | 11 | 33 | 100% | 100% | 100% critical, 95% overall | Yes |

- Run with `spur-holdout run --set A --target local` against `main` on 2026-12-24 by a separate session. Set A ran in four parts, one scenario at a time per queue service, and the figures are combined.
- All 33 scenarios passed format validation. No failures, so there are no symptoms to report.
- Scenario contents are held outside this repository and were not available to the integrator station.

**What set A does not cover.** The scenario writer reported these limits of holdout format version 1, in general terms:

- no fault injection: stopping a worker, slow or failing channels;
- no clock control;
- no unordered compare for merged files;
- no semantic compare for XML, CSV or fixed-width output;
- no way to assert the absence of an acknowledgement, of events or of an HTTP status.

So set A does not directly test **retries, crash recovery or deadlines**. Section 17 places duplicate deliveries, killed workers and slow channels in the load and chaos layer at G6, but G3 is where the engine's behaviour is first judged by tests the builders did not write. Until the format is extended, these behaviours rest on builder-written tests only: the `packages/engine/test` suites for the job framework, housekeeping (stuck leases, lost sends, lost flushes, overdue acknowledgements), deliver backoff and acknowledgements, all run in `pnpm verify` above.

The spec owner has asked for a proposed extension of the holdout format to close these gaps. It also bears on G4 (set B) and G5 (set C, console journeys).

## Open change requests

One CR is open. All others in `specs/cr/` are approved and applied.

| CR | Subject | Status |
| --- | --- | --- |
| CR-030 | `defineHook`: entry points for hook scripts | **Proposed (draft)**. It blocks the hook work package (outbound filename functions, route filter predicates, envelope field overrides; REQ-SCR-012). That package was planned to follow the P3 end-to-end path, so hooks are not built yet. It does not bear on the G3 condition. |

Approved since G2: CR-029 (`#` in whole-sort-key tracking inputs), CR-031 (exact run counts, WP-315), CR-032 (partner acknowledgement settings, WP-317), CR-033 (run listing and stats, WP-504), CR-034 (acknowledgement-state update and GS06 lookup, WP-308b), CR-035 (GSI5 net for `queued` items, WP-311c) and CR-036 (`MERGEQ#` key family, WP-306c).

## Open questions

One is open on `main`:

| Question | Subject | Status |
| --- | --- | --- |
| Q-310 | Can a test bench case expect a `MAPPING_LIMIT` error? | The spec owner decided on 2026-12-24 to keep it as built: a case cannot expect an error outcome, and a case whose run errors fails. The decision is recorded in #249, which is not merged yet. |

One more is open on the #249 branch only:

- Q-335: the shape of the new envelope fields (`controlNumberLimits`, `functionalIds`). Needed before WP-306d merges. It does not bear on G3.

All P3 questions from the plan (Q-253 to Q-258) and those raised during P3, up to Q-305, are answered on `main`.

## Decisions due at G3

None. Section 20 names no decision due at G3. D-05 stays with WP-610 in P6 (Q-251, carried from G2).

## Work packages and open PRs

All 32 P3 work packages in `specs/wp/` are merged: WP-301 (with 301b and 301c), WP-302, WP-303 (with 303b), WP-304, WP-305 (with 305b), WP-306 (with 306b and 306c), WP-307, WP-308 (with 308a, 308b and 308c), WP-309 (with 309b to 309e), WP-310, WP-311 (with 311b and 311c), WP-312, WP-313, WP-314, WP-315, WP-316 and WP-317. The last two merged were WP-306c (#241, size limit waived by the spec owner) and WP-301c (#248).

Open PRs that are not merged, apart from this one:

- **#249** `docs(specs): plan decided follow-ups and record q-310` (`factory:plan`): plans WP-313b (`onTrackingChange` on the local adapters, Q-280) and WP-306d (envelope wrap-around limits and GS01 ids, Q-274, plus the engine README warning about free counter re-sends), and records Q-310. It does not bear on G3.
- **#179** `ci: skip pr jobs whose turbo tasks match the base` and **#180** `ci: skip test jobs for spec-only changes`: open since 2026-12-23, unlabelled. CI changes only; they do not bear on G3.

## Follow-ups

None blocks G3.

1. **Holdout format extension.** The spec owner asked for a proposal covering fault injection, clock control, unordered and semantic compares, and absence assertions. Until then, retries, crash recovery and deadlines rest on builder-written tests. Once the extension exists, set A should gain scenarios for these behaviours.
2. **Holdout runner twins (G4).** Set B cannot run while the runner only drives the local-folder twin. The spec owner has asked for runner work to drive the SFTP, HTTP, AS2 and mail (with TLS) twins.
3. **Holdout runner parallelism.** Set A ran one scenario at a time per queue service, in four parts. The format allows scenarios of a set to run in parallel in their own tenants. Running a whole set in one invocation would make the gate report come from a single run.
4. **#249:** WP-313b, WP-306d and Q-335, as decided by the spec owner on 2026-12-24.
5. **CR-030 and the hook work package** (REQ-SCR-012), once the CR is approved.
6. **Coverage:** graphql branches fell from 85.60% to 80.96% since G2 and are close to the threshold.
7. Carried from G2: WP-610 (REQ-SCR-014 on Lambda, D-05, sandbox load stability), the memory-cap flag cleared by a later grow, and the duplicate mapping code race (needs a CR against `packages/db/schema`).

## Sources consulted

- `AGENTS.md`
- Spec sections 17 and 18, `specs/holdout-format.md`
- `specs/wp/` (P3 packages), `specs/cr/`, `specs/questions/` (Q-303 to Q-305, Q-310 and the open list), Q-335 on the #249 branch
- `specs/gates/G2-report.md`
- Holdout set A results as reported by the separate holdout session (figures and format limits only)
- Output of `pnpm verify` and `turbo run test:int --force` on `d910d4b`, and the per-package `coverage/coverage-summary.json` files
- `git log`, `gh pr list` and `gh run list` for this repository
