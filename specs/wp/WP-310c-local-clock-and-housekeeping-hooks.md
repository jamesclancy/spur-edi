# WP-310c: Injected clock and a run-now housekeeping pass for in-process local callers
Phase: P4 · Packages: apps/worker (src/local/runtime.ts, src/local/start.ts, src/housekeeping.ts and their tests), apps/api (its local adapter factory, `src/local-adapters.ts`, and `startLocalApi` options, with tests) · Depends on: WP-310, WP-311, WP-313b
Requirements: CR-037 decision point 2 (as approved); REQ-CON-006 (time through the `Clock` port), REQ-ARC-002, REQ-ARC-005; section 4 "Ports" (`Clock`), "Local topology"; section 16 "Operations" (the 15-minute housekeeping pass)

> **Blocked until CR-037 is approved.** This is the test-only hook of CR-037 decision point 2. If the spec owner rejects the hook, this package and WP-314o are dropped.

## Goal
A process that builds the local worker or the local API itself (the holdout runner) can give it a `Clock` of its choosing, and can run the worker's housekeeping pass now. Nothing changes for `pnpm dev`, `pnpm dev:lite`, `spur run` or the Lambda entries: there is no environment variable and no default other than the system clock.

## Inputs
- `apps/worker/src/local/runtime.ts` (`buildLocalRuntime`: the clock comes from `createAdapters` or `createLocalStackAdapters`, and the tracking store and snapshot store capture it), `src/local/start.ts` (`startLocalWorker`, `LocalWorkerOptions`, `startHousekeepingSchedules`), `src/housekeeping.ts` (`createHousekeeping`).
- WP-313b (planned in PR #249): `createLocalStackAdapters` and `createAdapters('memory')` build one tracking store per process with `onTrackingChange`; this package adds the clock beside that option, after it lands.
- `apps/api` local adapter factory and `startLocalApi`.
- `packages/ports` `Clock` (unchanged, frozen).

## Deliverables
- `buildLocalRuntime(runtime, source, { logger, clock? })` and the local adapter factories it calls take an optional `clock`; every adapter they build (tracking, snapshots, schedules, blobs where they read time, the indexer) uses it. Without it, behaviour is unchanged. The adapter packages get the option only where they do not have it yet (`packages/adapters-local`, `packages/adapters-aws` local-stack factory), each as an optional field.
- `LocalWorkerOptions.clock?` passed through, and `LocalWorker.housekeeping` exposing `every15m()` (and the daily pass) to run now, sharing the schedule's guards so a run-now and a scheduled run never overlap.
- `startLocalApi(source, logger, { clock? })` the same for the API's local adapters.
- No environment variable reads a clock offset; a test asserts that `parseLocalWorkerEnv` and the API's env schema accept no such variable.

## Acceptance criteria
- [ ] AC1 A worker built with a fake clock set one hour ahead writes artifact times, leases and acknowledgement deadlines from that clock (REQ-CON-006).
- [ ] AC2 With a fake clock past a file's `ackDueAt`, `housekeeping.every15m()` marks it `overdue` at once (REQ-ACK-004, section 16).
- [ ] AC3 A run-now pass while the scheduled pass runs waits or skips, and never runs two passes of one kind at once.
- [ ] AC4 Without a `clock` option, every existing worker and API test passes unchanged; `pnpm dev` starts as before.
- [ ] AC5 No frozen contract file changes (`packages/ports/src` included).

## Test plan
- Unit tests in `apps/worker/test/` and `apps/api/test/` with the memory runtime and a fake clock.

## Out of scope
- The runner's clock steps and queue delay cuts (WP-314o).

## Size
About 400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
