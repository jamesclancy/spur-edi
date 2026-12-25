# Gate G4 report: channels and digital twins

Prepared by: Integrator station · Date: 2026-12-25 · Commit: `2d900be` (origin/main, after #322)
Spec refs: section 17 "Phase gates", "Test layers", "Holdout scenarios" and "Digital twins"; section 18 P4 (WP-401 to WP-415) and the holdout runner packages (WP-314b to WP-314o); `specs/holdout-format.md`; CR-037

The gatekeeper decides. You approve Gate G4 by merging this PR.

The automated checks below were run on `2d900be`, on a shared machine with other agents running beside it. The holdout run was made on `64135e9`, one merge earlier (see "Holdout results").

## Recommendation: GO

The one G4 condition is met: in its final run, holdout set B passed 100% of its critical scenarios and 100% overall, against thresholds of 100% and 95%. All P4 work packages are merged, as are the runner packages set B needed and the fixes for the defects its first run found. The full test suite, the contract checks and the integration suite pass on `2d900be` once the timeouts and the one known flake are re-run alone. Every package meets its coverage threshold, and CI is green on main.

What approving G4 also accepts:

- **The final run came after a triage round.** The first run passed 118 of 133 (86 of 94 critical). A triage session corrected 11 scenarios and reported 4 defects (HB-1, HB-2, HB-6, HB-8). Builders fixed those from spec-level descriptions only, and the final run passed everything. The fixes went through the normal review, but set B has now been used to find defects once, so it is less independent than a set run once.
- **Six scenarios needed a re-run.** They failed first for infrastructure reasons and passed when re-run alone once. No scenario was changed between the two attempts. On this machine, local twins under load are the usual cause, but this report cannot check those six runs.
- **The holdout run was made one commit before the commit this report checks.** Main has gained only #322 since (WP-540, 23 files, all under `apps/web`). Set B does not exercise the console, so I don't think set B needs to run again.
- **Three questions stay open** with conservative readings built (Q-405, Q-545, Q-546). One point needs the spec owner's decision on product behaviour: Q-545 point 1, whether a scheduled poll that fails before its first file should write an `error` run. None bears on the G4 condition.

## Pass conditions (section 17, G4)

| Condition | Status | Evidence |
| --- | --- | --- |
| Holdout set B: 100% critical | **Met** | 94 of 94 critical scenarios passed (100%) in the final run. |
| Holdout set B: 95% overall | **Met** | 133 of 133 scenarios passed (100%) in the final run. |

The run: `spur-holdout run --set B --target local` against main `64135e9` on 2026-12-25, made by a separate session (section 17: builders never see scenarios). All 133 scenarios passed format validation. Scenario contents are held outside this repository and this report does not quote them.

## Automated checks on this commit

| Check | Result |
| --- | --- |
| `turbo run typecheck lint test test:contract build --concurrency=4 --force` (the turbo part of `pnpm verify`, with no cache) | 90 of 92 tasks passed in 10 min 46 s. `@spur/api#test` and `@spur/engine#test` failed on three timeouts only (see "Timeouts and flakes"). Each package passed in full when re-run alone, with coverage on: engine 911 of 911, api 363 of 363. Totals after the re-runs: 7,427 unit tests passed, 27 skipped in `@spur/channels`. An earlier run of the same command from the turbo cache had passed 92 of 92 tasks (79 cached). |
| License gate (`pnpm run license:check`) | Passed: 789 package versions checked. |
| Repo checks (`pnpm run repo:check`) | Passed: package.json files, markers, ADRs, verify pipeline, CI workflow, EDI arithmetic. |
| Unit tests in P4 packages | channels: 916 (27 skipped) <br>partner-simulator: 96 <br>load-generator: 14 <br>holdout-runner (runner twins and format 2): 361 <br>adapters-aws: 82 |
| Contract checks | Passed, 238 tests plus the GraphQL check. <br>- GraphQL schema contract (`@spur/graphql`): "Schema contract checks passed." <br>- Port contract suites (`@spur/adapters-local`): 188 <br>- `ScriptRuntime` contract (quickjs): 25 <br>- Mapping SDK API report: 12 <br>- Grammar schema: 6 <br>- Config snapshot: 5 <br>- D96A pack: 2 |
| `turbo run test:int --force --concurrency=4` with Testcontainers on rootless Podman (`DOCKER_HOST` set to the Podman socket, `TESTCONTAINERS_RYUK_DISABLED=true`) | 29 of 30 tasks passed in 7 min 42 s, none cached. `@spur/channels#test:int` failed on the known SFTP pinned-host-key flake and passed in full when re-run alone (119 passed, 4 skipped). Totals after the re-run: 855 tests passed, 4 skipped: <br>- api: 288 <br>- adapters-aws: 199 <br>- db: 158 <br>- channels: 119 (4 skipped), every channel adapter against its twin <br>- holdout-runner: 38 (runner twins against the local stack) <br>- config-compiler: 33 <br>- worker: 8 <br>- partner-simulator: 5 <br>- stack-health: 5 <br>- load-generator: 2 |
| CI on main | Success on the last 30 runs of the `ci` workflow on main, from `608b36f` (#293) to `2d900be` (#322, run 51848002286). |

### Timeouts and flakes

Each failure below is a timeout or a known local flake. Each passed when re-run alone, and none needed a code change.

| Test | First run | Re-run alone |
| --- | --- | --- |
| engine `REQ-GRM-005 Q-218 Q-191 AC5 the node cap counts one document, and fails only that document` | Timed out at 120 s | Passed in 20.3 s |
| engine `Q-293 Q-295 AC3 a reprocess killed between two send batches processes each new root once, and the run completes once` | Timed out at 20 s | Passed in 3.7 s |
| api `WP-538 bundle recompile > Q-657 AC9 exactly 1,000 compiles is within the limit` | Timed out at 20 s | Passed in 2.9 s |
| channels (integration) `REQ-CH-006 pinned host key passes; another pin fails test and poll with CHANNEL_AUTH before authentication` | Failed (a count was 21, expected 0). This is the known local SFTP flake. | The whole channels suite passed |

The other two known local flakes, the ftp-drop "cut before listing" test and the partner-simulator compose AC7 test, passed in the first run. The spec owner exempts two tests from this report. Both passed anyway: engine `REQ-SCR-003 Q-246 Q-247 AC5 MAPPING_MEMORY for a memory bomb, and the next document still runs` (2.2 s) and repo-checks `REQ-CON-005 passes on the real edi-core and engine packages` (14.9 s).

The API test that compiles 1,000 mappings took 2.9 s alone but more than 20 s under load. That is the cost the gateway concern in WP-538 was about (Q-657, limit lowered to 1,000). Moving the recompile out of the request is recorded in P7.

## Coverage per package

Thresholds from section 17: grammar and edi-core need 90% lines and branches, and all other packages need 80%. `vitest.shared.ts` enforces each threshold on lines, branches, functions and statements, so a package below its threshold fails its `test` task. The figures come from the forced run on `2d900be`. For engine and apps/api they come from the re-runs alone, which passed every threshold. P4 packages are listed first.

| Package | Threshold | Lines | Branches | Functions | Statements | Result |
| --- | --- | --- | --- | --- | --- | --- |
| **channels** (P4) | 80 | 96.61% | 88.62% | 92.65% | 94.74% | Pass |
| **tools/partner-simulator** (P4) | 80 | 96.80% | 93.79% | 91.37% | 96.19% | Pass |
| **tools/load-generator** (P4) | 80 | 93.10% | 95.38% | 80.39% | 91.41% | Pass |
| **tools/holdout-runner** (set B runner) | 80 | 89.80% | 83.92% | 82.69% | 88.32% | Pass |
| **adapters-aws** (WP-411) | 80 | 97.54% | 88.94% | 98.37% | 96.49% | Pass |
| edi-core | 90 | 99.70% | 95.78% | 100% | 99.33% | Pass |
| grammar | 90 | 100% | 95.23% | 100% | 99.76% | Pass |
| engine | 80 | 97.32% | 86.31% | 97.86% | 95.97% | Pass |
| script-runtime | 80 | 99.05% | 94.60% | 97.07% | 98.85% | Pass |
| mapping-sdk | 80 | 99.28% | 95.86% | 100% | 98.03% | Pass |
| test-fixtures | 80 | 98.86% | 97.01% | 100% | 99.01% | Pass |
| domain | 80 | 100% | 97.71% | 100% | 100% | Pass |
| ports | 80 | 100% | 100% | 100% | 100% | Pass |
| db | 80 | 92.11% | 86.98% | 93.50% | 92.44% | Pass |
| graphql | 80 | 97.43% | 88.22% | 97.00% | 96.04% | Pass |
| search | 80 | 99.25% | 92.96% | 97.10% | 99.09% | Pass |
| tracking | 80 | 99.15% | 96.33% | 97.87% | 98.97% | Pass |
| config-compiler | 80 | 98.43% | 94.44% | 97.39% | 98.36% | Pass |
| adapters-local | 80 | 98.47% | 94.31% | 97.66% | 97.70% | Pass |
| ui | 80 | 96.61% | 87.94% | 97.14% | 95.11% | Pass |
| apps/api | 80 | 90.94% | 82.56% | 89.47% | 88.93% | Pass |
| apps/cli | 80 | 96.66% | 90.90% | 88.52% | 97.09% | Pass |
| apps/indexer | 80 | 100% | 83.33% | 100% | 100% | Pass |
| apps/web | 80 | 97.07% | 87.05% | 97.61% | 95.51% | Pass |
| apps/worker | 80 | 90.73% | 88.38% | 90.62% | 90.90% | Pass |
| tools/codec-bench | 80 | 99.21% | 92.17% | 98.03% | 98.58% | Pass |
| tools/edifact-importer | 80 | 99.58% | 93.80% | 100% | 99.16% | Pass |
| tools/repo-checks | 80 | 96.45% | 86.11% | 93.20% | 94.53% | Pass |
| tools/script-bench | 80 | 96.59% | 82.89% | 84.09% | 95.54% | Pass |
| tools/stack-health | 80 | 99.16% | 88.03% | 95.76% | 97.81% | Pass |
| grammar-packs | n/a | n/a | n/a | n/a | n/a | Coverage turned off: generated pack, no source (51 tests and 2 contract tests pass) |

Packages close to their threshold:

- tools/load-generator (P4): functions 80.39%, unchanged since G1.
- apps/api: branches 82.56% (86.56% at G3).
- tools/holdout-runner: functions 82.69% (90.53% at G3) and branches 83.92% (94.31% at G3). The runner grew a lot for format 2 and the twins. Much of the new code runs only in its integration tests, which coverage does not count.
- tools/script-bench: branches 82.89%, unchanged since G2.
- apps/indexer: branches 83.33%, unchanged; a small package.

graphql branches recovered from 80.96% at G3 to 88.22% (WP-536).

## Holdout results

| Set | Target | Run | Commit | Scenarios | Critical | Passed | Critical passed | Overall | Critical rate | Threshold (G4) | Meets |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B (channels, digital twins, partner simulator) | local | First | `a4e1e12` | 133 | 94 | 118 | 86 | 88.7% | 91.5% | 100% critical, 95% overall | No |
| B | local | **Final** | `64135e9` | 133 | 94 | **133** | **94** | **100%** | **100%** | 100% critical, 95% overall | **Yes** |

- Both runs used `spur-holdout run --set B --target local` on 2026-12-25 and were made by a separate holdout session. In the final run, 0 scenarios failed format validation.
- **Re-runs in the final run:** 6 scenarios failed first for infrastructure reasons and passed when re-run alone once. No scenario was changed in the final run.
- **Between the two runs:** a separate triage session fixed 11 scenario mistakes and saw 1 flake. It reported these product and runner defects in spec terms only. Each was fixed, reviewed and merged before the final run:

| Id | Defect (spec terms) | Fixed by |
| --- | --- | --- |
| HB-1 | `testChannel` on an `s3` or `as2` channel answered `CONFIG_INVALID` without connecting (REQ-CH-005) | WP-539, #320 |
| HB-2 | Outbound channels with archive on made no archive copy (REQ-CH-012; Q-665, Q-667: copy made before the send) | WP-539, #320 |
| HB-6 | The holdout runner's artifact window missed artifacts after clock steps | WP-541, #321 |
| HB-8 | The runner's imap twin did not treat GreenMail's plain `NO` as a missing mailbox | WP-541, #321 |

  The same triage covered set C. HB-3 to HB-5 (console accessibility, fixed by WP-540, #322) and HB-7 (runner audit while a modal is open, WP-541) concern G5, not this gate.
- **Set B was deepened before the gate run.** Once all format 2 runner features had landed (WP-314h, i, m, n and o), a top-up moved pending format 2 scenarios into set B. So set B exercises what the G3 report listed as missing from format 1: fault injection, clock control, unordered and semantic compares, and absence assertions (CR-037).
- **Since the run:** main has gained only #322 (WP-540), which changes files under `apps/web` only. Set B's paths are untouched.
- Scenario contents are held outside this repository and were not available to the integrator station.

## Open change requests

None. Every CR in `specs/cr/` (CR-001 to CR-040) is approved. CR-030 (`defineHook`), open at G3, was approved and built in WP-318 to WP-321.

CR-037 (holdout format extension) is approved with two decision points deferred. Point 1 is `auto` format detection on an inbound leg, until a tenant needs it (Q-337). Point 6 is tenant settings on `--target aws`, deferred to G6. Neither bears on G4.

## Open questions

Three files in `specs/questions/` have `Status: open`. Each has a conservative reading built and marked in the code.

| Question | Raised by | Subject | Reading built | Bears on G4 |
| --- | --- | --- | --- | --- |
| Q-405 | WP-408c | Should an HTTP twin behaviour accept a `1xx` status? | Refused with `400`; only final statuses `200..599` are accepted. Client timeouts are tested with `delayMs`, and dropped connections with `drop: true`. | No. Twin test tooling only. |
| Q-545 | WP-314h | (1) A scheduled poll whose login fails writes no run, so no `schedule` run ends `error`. (2) Which archive copies `expect.archives` with `file` compares. | (1) The runner reads only what the product records. The scenario starts the route with `runRoute` and checks the `manual` run. (2) Every matching copy must compare equal. | Not to the condition. Point 1 asks about **product behaviour**: should the engine write an `error` run for a scheduled poll that fails before its first file? Today a failed scheduled login is visible as channel failures, not as a run. The spec owner should decide. |
| Q-546 | WP-314h | How the runner's twin logs in to an inbound channel that the manifest only observes and gives a deliberately wrong secret | Such a channel is claimed but never logged in to, prepared or cleaned. Outbound channels are always prepared and cleaned. | No. Runner behaviour only. |

All other questions (253 files) are answered.

## Decisions due at G4

None. Section 20 names no decision due at G4. D-05 stays with WP-610 in P6 (Q-251).

## Work packages and open PRs

All P4 work packages in `specs/wp/` are merged: WP-401, WP-402, WP-403, WP-404, WP-405 (with 405b, 405c and 405d), WP-406 (with 406b), WP-407, WP-408 (with 408b, 408c and 408d), WP-409, WP-410, WP-411, WP-412, WP-413, WP-414 and WP-415. Set B also needed the holdout runner packages, which are all merged: WP-314b to WP-314e (twins for SFTP, FTP and FTPS, S3 and AS2, HTTP, and mail) and WP-314f to WP-314o (format 2, CR-037). The holdout fixes are merged too: WP-539 (#320), WP-540 (#322) and WP-541 (#321).

Every work package file in `specs/wp/` has a merge on main. WP-004 merged as #5, whose title has no work package id.

Open PRs that are not merged, apart from this one:

- **#179** `ci: skip pr jobs whose turbo tasks match the base` and **#180** `ci: skip test jobs for spec-only changes`: open since 2026-12-23, unlabelled. These are old PRs that change CI only and are unrelated to G4. They were already listed at G3.

## P4 follow-ups recorded in the P7 backlog

The spec owner decided on 2026-12-25 that new follow-ups go to `specs/backlog/P7.md`, not into new work packages. None blocks G4. The entries that concern channels, twins and the holdout runner are:

- **Channels.**
  - With the destination policy on, an FTP server behind NAT that announces its private address in PASV fails. WP-413 AC3 requires this case to work; EPSV is tried first, so the case is only reached when EPSV is refused (#290 review).
  - Refusal log lines for the poll and send paths of the other adapters, and retiring the duplicate `http-out.destination-refused` line (#309, WP-414).
  - Imported bundles get no full settings-schema check of their channels (Q-587).
- **Twins and partner simulator.**
  - HTTP twin status-fault behaviours still match by path prefix (#308, WP-408d).
  - An apps/worker hook to set the AS2 stub's MDN mode (Q-590).
  - An ftp-drop test once returned `INTERNAL` instead of `CHANNEL_UNREACHABLE` on a cut before the listing. It was seen on main's code too, and it is a known local flake (#309 run).
- **Holdout runner.**
  - An integration scenario for moving files into a prepared `{scenario}` folder (#296).
  - A confusing "already exists" refusal when two channels on one twin prepare overlapping `{scenario}` folders (#288 review).
  - The console server's readiness check has no timeout and ignores the child's `error` event (#304 review).
  - Log the error code in `holdout.read_failed` (#305 review).
  - A port race in one runner test that picks a free port and then asks Docker to bind it (main CI `601a441`, passed on re-run).
  - Remove the now-redundant `removeTenantSchedules` (#310).

The other P7 entries concern the engine (envelope override hooks, the flush stage's file size limit, acknowledgement grammars), bundles and mappings (WP-537 and WP-538 reviews, including moving the recompile out of the API request), the API's schedule sync and the console (WP-535). They do not bear on G4.

## Follow-ups

None blocks G4.

1. **Q-545 point 1:** decide whether a failed scheduled poll should write an `error` run (a product change in `packages/engine`). Also answer Q-405 and Q-546 as built, or change them.
2. **Set B independence:** set B has been through one triage round. Consider fresh critical scenarios for the areas the defects touched (testing `s3` and `as2` channels, outbound archive copies) when set D is written for G6.
3. **Holdout re-runs:** 6 scenarios needed one re-run for infrastructure reasons. If the runner reported infrastructure failures separately, gate figures would be easier to check.
4. **Coverage:** holdout-runner functions fell from 90.53% to 82.69% and branches from 94.31% to 83.92% since G3; apps/api branches are at 82.56%.
5. **Bundle recompile time:** the 1,000-compile test exceeded 20 s under load. Moving the recompile out of the request (P7) would remove the risk from the API Gateway time limit.
6. Carried from G3: WP-610 (REQ-SCR-014 on Lambda, D-05, sandbox load stability) and the duplicate mapping code race (needs a CR against `packages/db/schema`).

## Sources consulted

- `AGENTS.md`
- Spec sections 17, 18 and 20; `specs/cr/` (CR-030, CR-037 and the status line of every CR); `specs/questions/` (Q-405, Q-545, Q-546 and the status line of every question); `specs/wp/` (P4 packages, WP-314b to WP-314o, WP-539 to WP-541); `specs/backlog/P7.md`
- `specs/gates/G3-report.md`
- Holdout set B results as reported by the separate holdout session (figures and defect descriptions in spec terms only)
- Output of `turbo run typecheck lint test test:contract build --force`, `turbo run test:int --force`, `pnpm run license:check` and `pnpm run repo:check` on `2d900be`, the re-runs alone, and the per-package `coverage/coverage-summary.json` files
- `git log`, `git diff 64135e9 2d900be`, `gh pr list` and `gh run list` for this repository
