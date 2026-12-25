# Gate G5 report: API and console

Prepared by: Integrator station · Date: 2026-12-25 · Commit: `2d900be` (origin/main, after #322)
Spec refs: section 17 "Phase gates", "Test layers" and "Holdout scenarios"; section 18 P5 (WP-501 to WP-541); section 14 REQ-WEB-007; `specs/holdout-format.md`; CR-037

The gatekeeper decides. You approve Gate G5 by merging this PR.

Every local run below was made on `2d900be`, on a shared machine where another agent was running the full suite for the G4 report at the same time.

## Recommendation: GO

Both G5 conditions are met.

1. Holdout set C passed 86 of 86 scenarios, with 67 of 67 critical (100%), on `2d900be`.
2. No accessibility audit found a serious issue:
   - set C's console audits (axe, both themes) found 0 serious issues;
   - the console's own gate audit (`pnpm test:e2e:stack`) covered 52 pages (26 screens in both themes) with 0 violations at any impact.

All 49 P5 work packages in `specs/wp/` are merged. These include the three holdout fixes, WP-539 to WP-541. On this commit:

- `pnpm verify` passes;
- the integration suite and the 141-test production-build e2e suite pass;
- every package meets its coverage threshold;
- CI on `main` is green.

Approving G5 also accepts the following points. None of them blocks the gate.

- **Two serious failures were found only by the holdout.** The first set C run found 5 serious accessibility issues: axe's `label-content-name-mismatch` rule on three controls (HB-3 to HB-5). The console's own axe runs had left out the `wcag21a` tag, so they never ran that rule. WP-540 fixed the controls. It also routed every console axe call through one shared helper with the holdout runner's tag list, so the console's tests and the holdout now run the same rules.
- **One stack journey failed once and passed on re-run.** In the first `pnpm test:e2e:stack` run, the "retry an error" journey got "Retry failed: Internal error" from the API. A re-run of the journeys on a fresh stack passed all 5, and set C's own retry journey passed. I could not find the cause, because the runner keeps only the last lines of the API log, and those had scrolled past the error. It is not on the list of known flakes. It is recorded below as a follow-up to watch.
- **CI does not run the stack journeys.** The section 17 journeys and the gate audit run only locally (`pnpm test:e2e:stack`). CI's `local stack` job checks only that the stack comes up healthy.

## Pass conditions (section 17, G5)

| Condition | Status | Evidence |
| --- | --- | --- |
| Holdout set C: 100% critical | **Met** | 67 of 67 critical scenarios passed (100%). Overall: 86 of 86 (100%). |
| Accessibility audit has no serious issues | **Met** | Set C's console audits (axe, light and dark themes): 0 serious issues. Console gate audit (`apps/web/e2e/journeys/2-a11y-audit.spec.ts`, REQ-WEB-007 AC8): 52 pages, 0 critical, 0 serious, 0 moderate, 0 minor. |

The holdout run was `spur-holdout run --set C --target local` against `main` at `2d900be` on 2026-12-25. A separate session made it (section 17: builders never see scenarios). All 86 scenarios passed format validation. The scenario contents are held outside this repository, and this report does not quote them.

## Automated checks on this commit

| Check | Result |
| --- | --- |
| `turbo run typecheck lint test test:contract build --concurrency=4`, then `license:check` and `repo:check` | Passed. 92 of 92 tasks in 14.5 s. 89 tasks came from the turbo cache, from earlier runs on identical inputs; lint and two contract tasks ran fresh. 7,427 unit tests passed; 27 were skipped in `@spur/channels`. The license gate checked 789 package versions. Repo checks passed: package.json files, markers, ADRs, verify pipeline, CI workflow, EDI arithmetic. |
| Unit tests in P5 packages | api: 363 <br>graphql: 570 <br>web: 472 <br>ui: 96 <br>cli: 42 |
| Contract checks | Passed: 238 tests plus the GraphQL check. <br>- GraphQL schema contract (`@spur/graphql`): "Schema contract checks passed." <br>- Port contract suites (`@spur/adapters-local`): 188 <br>- `ScriptRuntime` contract: 25 <br>- Mapping SDK API report: 12 <br>- Grammar schema: 6 <br>- Config snapshot: 5 <br>- D96A pack: 2 |
| `turbo run test:int --force --continue --concurrency=4` with Testcontainers on rootless Podman (`DOCKER_HOST` set to the Podman socket, `TESTCONTAINERS_RYUK_DISABLED=true`) | Passed after re-running 2 known timing flakes alone (see below). 855 tests passed and 4 were skipped: <br>- api: 288 <br>- adapters-aws: 199 <br>- db: 158 <br>- channels: 119 (4 skipped) <br>- holdout-runner: 38 <br>- config-compiler: 33 <br>- worker: 8 <br>- stack-health: 5 <br>- partner-simulator: 5 <br>- load-generator: 2 |
| `pnpm test:e2e`: Playwright against a production build (`next build`) with the mock API | Passed. 141 of 141 in 8.6 min (10 min 49 s including the build). No retries. |
| `pnpm test:e2e:stack`: section 17 journeys and the gate audit against `pnpm dev` on the local stack | Gate audit passed: 52 pages, 0 violations. Journeys: 4 of 5 passed in the first run, with "retry an error" failing and "publish a mapping" not run, because the file runs in serial mode. A re-run of `e2e/journeys/1-journeys.spec.ts` on a fresh stack passed 5 of 5. |
| CI on `main` | Success on the last 30 runs on `main`. The latest is run 51848002286 on `2d900be` (#322): verify, 5 web e2e shards, 10 integration jobs, local stack, osv-scanner, all passing. |

### Flakes seen

Each failure was re-run alone and passed. None reproduced.

1. **Integration, first attempt.** The first `test:int --force` run stopped at `@spur/stack-health`. Two tests (AC1 NFR-13 "healthy under 120s" and AC6) failed because greenmail did not become healthy in time, while the e2e build and the other agent's suite were loading the machine. Both passed in the second full run (5 of 5).
2. **Integration, second run (`--continue`).** All 30 tasks ran; 2 tests failed in `@spur/channels`:
   - the SFTP pinned-host-key test (a known local flake);
   - `REQ-CH-005 ftps a connection dropped mid-download fails the poll with CHANNEL_UNREACHABLE`. The download finished before the cut, so the poll received the file. This is the same timing family as the known ftp-drop "cut before listing" flake, but a different case.

   Re-run alone, `test/ftp-drop.int.test.ts` and `test/sftp.int.test.ts` passed 36 of 36.
3. **Stack journey "retry an error".** It failed once with "Retry failed: Internal error" shown on the Errors screen, and passed on re-run. This is not a known flake, and the API's error log line was not kept. See "Follow-ups".

The partner-simulator compose AC7 test and the palette Ctrl+K e2e test passed. The two tests the spec owner exempted, engine REQ-SCR-003 AC5 and repo-checks REQ-CON-005, ran from the turbo cache as passed.

## Coverage per package

Thresholds from section 17: grammar and edi-core need 90% lines and branches, and all other packages need 80%. `vitest.shared.ts` enforces each threshold on lines, branches, functions and statements, so a package below its threshold fails its `test` task. The figures come from the per-package `coverage/coverage-summary.json` files of the run on `2d900be`; cached packages had them restored from the cache. P5 packages are listed first.

| Package | Threshold | Lines | Branches | Functions | Statements | Result |
| --- | --- | --- | --- | --- | --- | --- |
| **apps/api** (P5) | 80 | 90.94% | 82.56% | 89.47% | 88.93% | Pass |
| **graphql** (P5) | 80 | 97.43% | 88.22% | 97.00% | 96.04% | Pass |
| **apps/web** (P5) | 80 | 97.07% | 87.05% | 97.61% | 95.51% | Pass |
| **ui** (P5) | 80 | 96.61% | 87.94% | 97.14% | 95.11% | Pass |
| **apps/cli** | 80 | 96.66% | 90.90% | 88.52% | 97.09% | Pass |
| edi-core | 90 | 99.70% | 95.78% | 100% | 99.33% | Pass |
| grammar | 90 | 100% | 95.23% | 100% | 99.76% | Pass |
| engine | 80 | 97.32% | 86.31% | 97.86% | 95.97% | Pass |
| apps/worker | 80 | 90.73% | 88.38% | 90.62% | 90.90% | Pass |
| apps/indexer | 80 | 100% | 83.33% | 100% | 100% | Pass |
| adapters-aws | 80 | 97.54% | 88.94% | 98.37% | 96.49% | Pass |
| adapters-local | 80 | 98.47% | 94.31% | 97.66% | 97.70% | Pass |
| channels | 80 | 96.61% | 88.62% | 92.65% | 94.74% | Pass |
| config-compiler | 80 | 98.43% | 94.44% | 97.39% | 98.36% | Pass |
| db | 80 | 92.11% | 86.98% | 93.50% | 92.44% | Pass |
| domain | 80 | 100% | 97.71% | 100% | 100% | Pass |
| mapping-sdk | 80 | 99.28% | 95.86% | 100% | 98.03% | Pass |
| ports | 80 | 100% | 100% | 100% | 100% | Pass |
| script-runtime | 80 | 99.05% | 94.60% | 97.07% | 98.85% | Pass |
| search | 80 | 99.25% | 92.96% | 97.10% | 99.09% | Pass |
| test-fixtures | 80 | 98.86% | 97.01% | 100% | 99.01% | Pass |
| tracking | 80 | 99.15% | 96.33% | 97.87% | 98.97% | Pass |
| tools/codec-bench | 80 | 99.21% | 92.17% | 98.03% | 98.58% | Pass |
| tools/edifact-importer | 80 | 99.58% | 93.80% | 100% | 99.16% | Pass |
| tools/holdout-runner | 80 | 89.80% | 83.92% | 82.69% | 88.32% | Pass |
| tools/load-generator | 80 | 93.10% | 95.38% | 80.39% | 91.41% | Pass |
| tools/partner-simulator | 80 | 96.80% | 93.79% | 91.37% | 96.19% | Pass |
| tools/repo-checks | 80 | 96.45% | 86.11% | 93.20% | 94.53% | Pass |
| tools/script-bench | 80 | 96.59% | 82.89% | 84.09% | 95.54% | Pass |
| tools/stack-health | 80 | 99.16% | 88.03% | 95.76% | 97.81% | Pass |
| grammar-packs | n/a | n/a | n/a | n/a | n/a | Coverage turned off: generated pack, no source (51 tests and 2 contract tests pass) |

Packages close to their threshold:

- tools/load-generator: functions 80.39%, unchanged since G1.
- tools/holdout-runner: functions 82.69% and branches 83.92%, down from 90.53% and 94.31% at G3 as the format 2 runner grew.
- apps/api (P5): branches 82.56%, down from 86.56% at G3.
- tools/script-bench: branches 82.89%, unchanged since G2.
- apps/indexer: branches 83.33%, a small package (7 tests).

graphql branches recovered from 80.96% at G3 to 88.22% (WP-536).

## Holdout results

| Set | Run | Commit | Scenarios | Passed | Overall | Critical | Critical rate | Serious a11y issues | Meets G5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C (API and console, operator workflows) | Final | `2d900be` | 86 | 86 | 100% | 67 of 67 | 100% | 0 | Yes |
| C | First | `a4e1e12` | 86 | 76 | 88% | 59 of 67 | 88% | 5 | No |

- Both runs used `spur-holdout run --set C --target local` on 2026-12-25 and were made by the separate holdout session.
- **Final run.** All 86 scenarios passed format validation. The holdout session corrected 1 scenario it judged wrong against the spec. There were no flakes and no product bugs.
- **Between the runs.** A triage session corrected scenario mistakes and reported the product and runner defects in spec terms only. Each defect below was fixed, reviewed and merged before the final run:
  - **HB-3, HB-4, HB-5** (serious, WCAG 2.2 SC 2.5.3 Label in Name, REQ-WEB-007). axe `label-content-name-mismatch` fired on the Outbound resend-to-another-channel button, the Mapping studio version-diff button and the grammar structure tree items. Fixed by WP-540 (#322). The console's own e2e axe runs had left out the `wcag21a` tag. WP-540 made one shared helper with the holdout runner's tag list (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`) for every console axe run, with a check that keeps it that way.
  - **HB-7.** The holdout runner refused to audit while a modal dialog was open. Fixed by WP-541 (#321).
- **Set C was deepened before the gate run.** The WP-314m top-up moved the pending format 2 scenarios in, including console journeys with accessibility audits, which CR-037 made possible.
- **Set B (G4)** also passed 133 of 133 on `main` at `64135e9`. The G4 report covers it.
- Scenario contents are held outside this repository and were not available to the integrator station.

## Accessibility audit evidence

| Source | Scope | Rules | Result |
| --- | --- | --- | --- |
| Holdout set C, final run | Console journeys in set C, light and dark themes | axe, holdout runner `AUDIT_TAGS` | 0 serious issues |
| `pnpm test:e2e:stack`, `2-a11y-audit.spec.ts` (REQ-WEB-007 AC8) on `2d900be` | 26 section 14 screens × 2 themes = 52 pages, against `pnpm dev` with the real API | `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa` | 0 critical, 0 serious, 0 moderate, 0 minor |
| `pnpm test:e2e` (production build, mock API) | Every screen spec's axe tests in light and dark, through the shared helper | Same tag set | 141 of 141 passed |

The 26 screens are: Dashboard, Errors, Inbound, Documents, Outbound, Trace, Runs, and the following screens with their item pages: Partners, Channels, Routes, Translations, Grammars, Mapping studio (list and studio), Code lists. Also Counters and state, Users, API keys, Config bundles and Audit log.

The committed `apps/web/e2e/a11y-report.json` (regenerated by WP-540) has the same summary. My regenerated copy differed only in `generatedAt` and the random trace id in the Trace screen's path, so it is not committed.

## Open change requests

None. All 19 CRs in `specs/cr/` are approved. CR-037 (holdout format 2) is approved with decision point 1 deferred. That point names a frozen-contract change that a later work package would need; it does not bear on G5.

Approved since G3: CR-030 (`defineHook`), CR-037 (holdout format 2), CR-038 (outbound destination policy), CR-039 (verified email), CR-040 (merge batch size cap and counter ranges).

## Open questions

Three are `Status: open` on `main`. Each has a conservative reading built and marked in code. None concerns the API or the console.

| Question | Subject | Reading built |
| --- | --- | --- |
| Q-405 | A `1xx` status in an HTTP twin behaviour (partner simulator) | `status` limited to `200..599`; a `1xx` request is refused with 400. |
| Q-545 | A scheduled poll whose login fails writes no run; which archive copies `expect.archives` compares (holdout runner) | The runner reads only what the product records; the scenario uses `runRoute`. |
| Q-546 | The runner's twin login for a channel the manifest only observes (holdout runner) | An observe-only inbound channel is held but never logged in to. |

All P5 questions raised up to Q-668 are answered on `main`.

## Work packages and open PRs

All 49 P5 work packages in `specs/wp/` are merged, WP-501 to WP-541, with their letter suffixes. The last three were the holdout fixes:

- WP-539 (#320): `testChannel` connects s3 and as2 channels (HB-1), and outbound files are archived on send (HB-2);
- WP-541 (#321): holdout runner clock window, modal audit and imap twin (HB-6 to HB-8);
- WP-540 (#322): console accessible names (HB-3 to HB-5).

Open PRs that are not merged, apart from this one:

- **#179** `ci: skip pr jobs whose turbo tasks match the base` and **#180** `ci: skip test jobs for spec-only changes`: open since 2026-12-23, unlabelled, CI changes only. They are old and unrelated, and do not bear on G5.

## P5 follow-ups (P7 backlog)

The spec owner decided on 2026-12-25 that new follow-ups go to `specs/backlog/P7.md` rather than into new work packages. It holds 36 entries. None blocks G5. In summary:

- **Bundles (WP-537, WP-538):**
  - move the recompile out of the API request, so large bundles never meet the gateway time limit (now capped at 1,000 compiles);
  - recompile versions imported before WP-538 and flag any whose script does not match its source;
  - remove mapping source from bundle previews and the `saveMappingDraft` and `publishMapping` audit entries;
  - delete stored test files when an import rolls back;
  - add an optional preview note when the compiled script differed;
  - run a full settings-schema check of imported channels.
- **Console and API:**
  - show merge caps in the route list text;
  - align the token verifier's discovery fetch with the userinfo client on redirects;
  - fix the palette e2e Ctrl+K-before-hydration flake;
  - narrow `@spur/api`'s `./src/*` export;
  - add the grammar validator's `uri` RegExp reuse;
  - stop a tenant grammar draft from being published at the name and version of a shared grammar it does not extend.
- **Engine and worker:**
  - envelope override hooks for merged files and related hook edge cases (WP-321);
  - `SPUR_MAX_FILE_BYTES` for the worker's flush stage;
  - a runbook note on control-number gaps;
  - an ack grammar record at `translated`;
  - schedule sync cleanup on shared runtimes (WP-310d).
- **Channels:**
  - refusal log lines for the other adapters and the duplicate `http-out` line (WP-414);
  - FTP PASV behind NAT with the destination policy;
  - HTTP twin fault matching by path prefix;
  - the ftp-drop INTERNAL-instead-of-CHANNEL_UNREACHABLE flake.
- **Holdout runner:**
  - a port race in one test;
  - the console server readiness timeout;
  - an error code in `holdout.read_failed`;
  - overlapping `{scenario}` folder messages;
  - an AS2 MDN mode hook.

## Follow-ups from this report

1. **"Retry an error" journey INTERNAL error.** Seen once, not reproduced. The stack runner should keep the full API and worker logs of a failed run (or at least every `errorCode` line), so a one-off like this can be diagnosed. If it recurs, it should be treated as a product bug in `retryArtifacts`.
2. **Run the stack journeys and gate audit in CI.** Today only the stack's health is checked in CI. Running `pnpm test:e2e:stack` there would keep the section 17 journeys and REQ-WEB-007 AC8 under the same automatic gate as the rest.
3. **Integration flakes under load:**
   - greenmail readiness in the stack-health AC1 and AC6 tests;
   - the ftps "dropped mid-download" case (the cut can arrive after the download ends).

   Both are candidates for the P7 backlog.
4. **Coverage:** tools/holdout-runner functions (82.69%) and apps/api branches (82.56%) have fallen towards the 80% threshold since G3.

## Sources consulted

- `AGENTS.md`
- Spec sections 14 (REQ-WEB-007), 17 and 18; `specs/holdout-format.md`
- `specs/wp/` (P5 packages, WP-540, WP-314m), `specs/cr/`, `specs/questions/` (open list), `specs/backlog/P7.md`
- `specs/gates/G3-report.md`
- Holdout set C results as reported by the separate holdout session (figures and defect summaries only)
- Output of `turbo run typecheck lint test test:contract build`, `turbo run test:int --force`, `pnpm test:e2e` and `pnpm test:e2e:stack` on `2d900be`; per-package `coverage/coverage-summary.json` files; `apps/web/e2e/a11y-report.json`
- `git log`, `gh pr list` and `gh run list` / `gh run view` for this repository
