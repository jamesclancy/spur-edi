# WP-310d: Local worker stop on a shared runtime, the `spur run` AS2 stub, and a declared link for the WP-313b AC5 test
Phase: P4 · Packages: apps/worker (`src/local/start.ts`, `test/int/local-hook.int.test.ts`, `package.json` devDependencies, their tests), apps/cli (`src/connect.ts` and its test), apps/api (`package.json` `exports` only) · Depends on: WP-310b, WP-310c, WP-313b
Requirements: REQ-ARC-005, REQ-ARC-006, REQ-CH-002, REQ-CH-010, REQ-ACK-005; section 4 "Local topology"; section 8 run modes (scheduled, manual); section 11 channel table (local twins); Q-280, Q-287 point 2, Q-302; follow-ups of PRs #252, #256 and #262

## Goal
Three loose ends in the local apps are tied. `startLocalWorker().stop()` removes the poll schedules it added when it runs on a runtime it does not own, so a stopped worker stops polling; today only the holdout runner does this for itself. `spur run` builds its channel registry with the AS2 stub folder, so `runRoute` on an `as2`-fed route works there as it does in `pnpm dev`. The worker's integration test of WP-313b AC5 imports the API's local adapters through a declared workspace dependency instead of a relative path, so `test:int:affected` re-runs it when the API file changes.

## Inputs
- `apps/worker/src/local/start.ts`: `LocalWorkerOptions.runtime` ("A runtime passed in is left open"), `stop()`, the per-tenant schedule sync (`syncSchedules`, `scheduleIdOf` in `packages/engine/src/runs/schedules.ts`).
- `tools/holdout-runner/src/local/worker.ts` `removeTenantSchedules` (PR #262): the runner's own workaround, which can stay or call the worker's fix.
- `apps/cli/src/connect.ts`: `buildLocalChannelRegistry(runtime.runtime, s3)` without `as2StubRoot`; `apps/worker/src/local/env.ts` `SPUR_AS2_STUB_DIR`; `prepareAs2StubRoot` in `start.ts`.
- `apps/worker/test/int/local-hook.int.test.ts`: `import { createLocalApiAdapters } from '../../../api/src/local-adapters.ts'`. `@spur/api` does not depend on `@spur/worker`, so a devDependency makes no cycle.

## Deliverables
1. **Worker stop.** When the worker was given a runtime, `stop()` removes the poll schedules of every tenant it synced, before it stops the consumer; on a runtime it owns, behaviour is unchanged. The doc comment of `runtime` says so.
2. **Runner.** `tools/holdout-runner` may keep `removeTenantSchedules` (it is harmless twice); no change is required there.
3. **CLI.** `spur run` reads `SPUR_AS2_STUB_DIR` with the worker's env schema (default as in `pnpm dev`), prepares it with the worker's helper, and passes it to `buildLocalChannelRegistry`. An unavailable stub folder is reported as the worker reports it, and `spur run` still works for other channel types.
4. **Declared link.** `apps/api/package.json` exports `./local-adapters`; `apps/worker` adds `@spur/api` as a devDependency and the AC5 test imports `@spur/api/local-adapters`.

## Acceptance criteria
- [ ] AC1 Two local workers on one shared memory runtime, each for its own tenant with a one-second poll schedule: after the first stops, its tenant's channel is not polled again, and the second tenant's still is. Written first, it fails on main (REQ-CH-002, PR #262 review).
- [ ] AC2 A worker that owns its runtime stops as before; the existing `start.test.ts` cases pass unchanged (REQ-ARC-005).
- [ ] AC3 `spur run` with `SPUR_AS2_STUB_DIR` pointing at a prepared folder runs a manual `runRoute` on an `as2`-fed route through the stub's poll, not the fallback list; on main it is refused (REQ-CH-010, Q-302).
- [ ] AC4 `spur run` with the stub folder missing still runs a route fed by `localdir`, and logs that the AS2 stub is unavailable without a path in the message.
- [ ] AC5 `apps/worker/test/int/local-hook.int.test.ts` imports `@spur/api/local-adapters`; `grep -rn "api/src" apps/worker/test` finds nothing; `turbo run test:int --filter=...[HEAD^] --dry-run` after touching only `apps/api/src/local-adapters.ts` lists `@spur/worker` (REQ-ARC-006, Q-280).

## Test plan
- `apps/worker` unit test with a shared memory runtime and a fake clock (AC1, AC2).
- `apps/cli` test of `connect` with a temporary stub folder (AC3, AC4).
- The existing worker integration job for AC5, plus the turbo dry run recorded in the PR.
- Test names carry the ids, for example `REQ-CH-002 stopping a worker on a shared runtime removes its schedules`.

## Out of scope
- The `aws` worker entries (WP-604).
- Moving the AC5 test into the API's integration job (it has no S3 or SQS).

## Size
About 300 to 500 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
