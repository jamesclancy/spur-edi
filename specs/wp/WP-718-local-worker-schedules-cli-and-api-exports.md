# WP-718: Local worker schedules, `spur run` warnings and `@spur/api` exports
Phase: P7 · Packages: apps/worker (`local/start.ts`), packages/engine (`runs/schedules.ts`: partial result on failure), apps/cli (`connect.ts`, tests), apps/api (`package.json` exports), the importers of `@spur/api/src/*` (apps/web, apps/cli, tools/holdout-runner: import paths only) · Depends on: WP-310d, WP-309c, WP-501
Requirements: section 4 "Local topology" (worker with scheduler); section 8 run modes (scheduled); REQ-CON-008; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #310 review "if a tenant's schedule sync fails partway, the schedules already added are not recorded and outlive `stop()` on a shared runtime"; #310 review "two workers serving one tenant on a shared runtime share schedule ids; document it"; #310 review "narrow `@spur/api`'s `./src/*` export to explicit subpaths"; #310 review "no direct test of `spur run`'s stderr warning sink or the close-runtime-on-error branch of `connectLocalStack`"; #310 (WP-310d) "friendlier `spur run` warnings than JSON"

## Goal
Schedules added by a sync that then fails are recorded and removed by `stop()`. The shared-runtime
caveat (two workers for one tenant share schedule ids) is documented where `scheduleIdOf` and
`startLocalWorker` are. `spur run` prints warnings as readable lines and has tests for its warning sink
and for closing the runtime when connecting fails. `@spur/api` exports explicit subpaths instead of
`./src/*`.

## Inputs
- `apps/worker/src/local/start.ts:129-139,284,300`; `packages/engine/src/runs/schedules.ts:25,94-168`; `apps/cli/src/connect.ts:20-24,88-99`; `apps/api/package.json:51` and its importers.

## Deliverables
1. `syncSchedules` reports the upserted ids even when it throws (an error carrying the partial result, or a result with an error field); the local worker records them for `stop()`.
2. Comment and README note on shared schedule ids.
3. `spur run` warning lines: `warning: <message> (<code>)`, JSON kept behind `--json`.
4. Tests for the warning sink and the close-on-error branch.
5. Explicit `exports` subpaths for `wiring`, `node-adapter`, `local-adapters`, `auth`, `config`, `mock-server`, `persisted-documents`; importers updated.

## Acceptance criteria
- [ ] AC1 A sync that fails after adding two schedules leaves both recorded, and `stop()` removes them on a shared runtime (backlog #310).
- [ ] AC2 `spur run` prints a warning as one readable line on stderr; with `--json` it prints the JSON line (backlog #310).
- [ ] AC3 When connecting the local stack fails after the runtime opened, the runtime is closed (test with a failing step) (backlog #310).
- [ ] AC4 Importing `@spur/api/src/anything-else.ts` fails to resolve; every existing importer builds and its tests pass (backlog #310).
- [ ] AC5 The shared schedule id caveat appears in `apps/worker` docs next to `startLocalWorker` (backlog #310).

## Test plan
Unit tests in apps/worker, packages/engine and apps/cli; `pnpm verify:affected` across importers.

## Out of scope
Changing schedule ids. Production scheduling (EventBridge Scheduler).

## Size
About 300 to 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
