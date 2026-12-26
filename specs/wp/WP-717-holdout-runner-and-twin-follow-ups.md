# WP-717: Holdout runner and twin follow-ups
Phase: P7 · Packages: tools/holdout-runner (`local/target.ts`, `console/server.ts`, `local/worker-child.ts`, `local/worker.ts`, `local/as2-mdn.ts`, tests), tools/partner-simulator (`capture.ts` behaviours), apps/worker (`local/start.ts`, `local/channels.ts`: AS2 stub MDN mode option) · Depends on: WP-314g, WP-314h, WP-314m, WP-314n, WP-408d, WP-310d, WP-407
Requirements: section 17 (holdout scenarios, digital twins); `specs/holdout-format.md`; Q-582, Q-590; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #288 review "two channels on one twin preparing an overlapping `{scenario}` folder get a confusing 'already exists' refusal"; Q-590 (#299) "an apps/worker hook to set the AS2 stub's MDN mode"; #304 review "the holdout console server readiness check has no timeout and ignores the child's `error` event"; #305 review "log the error code in `holdout.read_failed`"; #308 (WP-408d) "HTTP twin status-fault behaviours still match by path prefix"; #310 (WP-310d) "remove the holdout runner's now-redundant `removeTenantSchedules`"; #314 (WP-537) "console-stack.int test could take its test case from the bundle (SPEC-Q-582)"

## Goal
Seven test-tooling follow-ups. Overlapping prepared `{scenario}` folders get a refusal that names both
channels and the shared folder. The local worker takes an AS2 stub MDN mode option, and the runner uses
it instead of patching the stub. The console server readiness check has a timeout and fails on the
child's `error` event. `holdout.read_failed` logs the error's `code` when it has one. HTTP twin status
faults match exact paths, like captures do. The redundant `removeTenantSchedules` is removed. The
console-stack integration test takes its mapping test case from the scenario bundle.

## Inputs
- `tools/holdout-runner/src/local/target.ts:531-532`, `console/server.ts:100-121`, `local/worker-child.ts:13,26-27,40,47-53,149`, `local/worker.ts:234-258,302`, `local/as2-mdn.ts`, `test/console-stack.int.test.ts:183-217,399`; `tools/partner-simulator/src/capture.ts:58,153-197`; `apps/worker/src/local/channels.ts:95`; Q-582, Q-590.

## Deliverables
1. Overlap check at bind time with a message naming both channel codes and the folder.
2. `startLocalWorker({ as2MdnMode })` passed to the AS2 stub; the runner's patch removed.
3. Readiness check: `AbortSignal.timeout`, overall deadline, `child.on('error')` rejects.
4. `reasonOf` includes `error.code` for non-Spur errors (pg, errno).
5. Status-fault behaviours keyed by exact path (prefix kept only where a scenario asks for it explicitly, if the format allows; otherwise exact only) and runner callers updated.
6. `removeTenantSchedules` and its test removed.
7. console-stack test reads the test case from the bundle (`// SPEC-Q-582` removed).

## Acceptance criteria
- [ ] AC1 Two channels preparing overlapping `{scenario}` folders are refused before the scenario runs with a message naming both channels and the folder (backlog #288).
- [ ] AC2 A scenario that sets the AS2 MDN mode gets it through the worker option; `as2-mdn.ts` no longer patches the stub (Q-590).
- [ ] AC3 A console server that never answers fails readiness within the configured deadline; a child that fails to spawn rejects at once (backlog #304).
- [ ] AC4 `holdout.read_failed` carries `code` for a pg error and an errno error (backlog #305).
- [ ] AC5 An HTTP twin status fault on `/a` does not apply to `/a/b` (backlog #308).
- [ ] AC6 `removeTenantSchedules` no longer exists and schedules are still removed at scenario end by `stop()` (backlog #310).
- [ ] AC7 The console-stack integration test passes with the test case taken from the bundle (backlog #314).

## Test plan
Unit tests in tools/holdout-runner and tools/partner-simulator; the existing integration suites.

## Out of scope
Holdout format changes. Reading or writing holdout scenarios.

## Size
About 500 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
