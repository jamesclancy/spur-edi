# WP-858: The local worker follows schedule changes, and one failing schedule does not stop the others
Phase: P8 · Packages: apps/worker, packages/engine, README.md · Depends on: WP-309c, WP-718, WP-855
Requirements: REQ-CH-002; Q-289 (amended)

## Goal
The local worker read the poll schedules once at start, so a schedule changed in the console did
nothing until a restart, and a failed sync was not tried again. In every runtime, one schedule that
failed stopped the tenant's remaining ones. When this is done, a local worker applies schedule
changes within seconds and retries failures, and a failing schedule affects only itself.

## Deliverables
1. `apps/worker/src/local/schedules.ts`: the check at start and every `SPUR_SCHEDULE_SYNC_MS`.
2. `syncSchedules` goes on after a failure and records what it applied, keeping the old version, so
   the next sync repeats only what is missing.
3. README: schedule changes, the tenants served and missed runs.

## Acceptance criteria
- [ ] AC1 A cron added, changed or removed while the local worker runs takes effect without a restart
  (REQ-CH-002).
- [ ] AC2 One failing schedule does not stop the others; it is retried alone, and logged once per
  distinct failure (REQ-CH-002).
- [ ] AC3 Schedules of a partly applied version are removed or set again by the next one
  (REQ-CH-002).
- [ ] AC4 `stop()` removes schedules added while the worker ran and follows no more (REQ-CH-002).

## Test plan
Unit tests for each criterion, and AC1 end to end on the local stack; the WP-309c and WP-718 tests
stay unchanged.

## Out of scope
- Event sources following configuration changes.
- Tenants outside `SPUR_WORKER_TENANTS`.
- `pnpm dev:lite` seeing the API's changes (Q-280).
- Showing a channel's next run, and catching up missed runs.

## Frozen contracts
None.

## New dependencies
None.
