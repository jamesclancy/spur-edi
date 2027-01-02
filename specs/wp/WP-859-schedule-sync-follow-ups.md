# WP-859: Schedule sync follow-ups: the failure log names the channels, and two missing tests
Phase: P8 · Packages: packages/engine, apps/api, apps/worker, docs/runbooks · Depends on: WP-857, WP-858
Requirements: REQ-CH-002

## Goal
The reviews of WP-857 and WP-858 left three small points. A failed schedule sync is logged with its
tenant but not its channels. Two behaviours of the housekeeping retry are right but untested. One
rare way a schedule can be left behind is not written down.

## Deliverables
1. `ScheduleSyncError.failedChannels`, and `failedChannels` (a count) and `channelIds` (at most ten) in
   `housekeeping.schedules_failed`, `api.schedules_failed` and `worker.schedules_failed`.
2. The two tests, and the limitation in WP-857.

## Acceptance criteria
- [ ] AC1 The retry removes the schedule of a recorded channel that left the configuration, and treats
  only a missing snapshot as nothing to do (REQ-CH-002).
- [ ] AC2 The three failure lines name the channels whose schedule failed, never a cron or a setting
  (REQ-CH-002).

## Test plan
Unit tests for each criterion.

## Out of scope
Any change to which schedules are applied or retried.

## Frozen contracts
None.

## New dependencies
None.
