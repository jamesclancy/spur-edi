# WP-309b: Scheduled runs, poll fan-out, and whole-pipeline budgets
Phase: P3 · Packages: packages/engine (runs, ingest) · Depends on: WP-309, WP-401
Requirements: REQ-CH-002, REQ-CH-007, REQ-CH-011, REQ-TRK-002, REQ-ENG-003, REQ-ENG-015, NFR-09; section 8 "Run modes" (scheduled), "Physical jobs" (`ingest`); section 4 "Scheduler"; Q-049, Q-051, Q-098, Q-256

## Goal
Routes with polling inbound channels run on their cron. A schedule per channel (`schedule_cron`, `timezone`) is kept in the `ScheduleStore` and sends an `ingest` job on each tick. The `ingest` handler starts one run per route per tick and polls the channel through WP-401's `pollChannel` with the WP-302 sink; the tick is skipped when the previous run still holds the channel's poller lease (Q-049: the lease and poll memory live in the state store). The package also proves the whole pipeline's budgets on the memory adapter set: the write budget on the happy path (REQ-TRK-002 as amended by CR-031) and no duplicate artifacts under a queue that delivers every message twice (NFR-09).

## Inputs
- Section 8 run modes (scheduled) and the `ingest` job; section 4 scheduler (EventBridge Scheduler in AWS, `node-cron` locally, both behind `ScheduleStore`); section 11 REQ-CH-002, 007, 011.
- `packages/channels` `pollChannel(channel, deps)` with the sink and a run id (Q-051), channel lease and state (`createChannelStateStore`, Q-049), health and `ChannelPollFailures` (REQ-CH-011).
- `ScheduleStore.upsert/remove`; `CompiledChannel.scheduleCron`, `timezone`.
- `packages/tracking` write meter (`write-meter.ts`) for REQ-TRK-002.
- Q-256 (decided 2026-12-23): one ingest job per channel poll, with the channel id as `artifactId`, guarded by the channel's poller lease (Q-049); `pollChannel` receives that poll's files in-process with the channel's `maxConcurrency`. The job message schema does not change.
- Q-098 (SFTP connection reuse, still pending): no behaviour here depends on it.

## Deliverables
- `syncSchedules(tenantId, config)`: upserts a schedule per active inbound channel with a cron and removes stale ones; called when a new snapshot version is seen.
- `ingest` stage handler: one run per route per tick (trigger `schedule`), started `open` and sealed when the poll has created its files (CR-031), skip when the poller lease is held, call `pollChannel` with the sink; record poll failures for channel health.
- Pipeline budget tests: a write-counting tracking wrapper over the memory store asserts the REQ-TRK-002 budget with merge `none`: at most 28 write units for a single-document file and 15 per document for a 500-document file, plus 2 for each control number; a duplicating queue wrapper runs the same flows and asserts identical artifacts and outputs.

## Acceptance criteria
- [ ] AC1 A channel with `*/5 * * * *` gets one schedule; deactivating it removes the schedule (section 8 scheduled).
- [ ] AC2 A tick polls the channel and processes its files under one run with trigger `schedule`; a tick while the previous poll holds the lease is skipped (section 8 "skipped if the previous run still holds the channel lease", REQ-CH-007).
- [ ] AC3 Remote files are touched (post-action) only after the sink commits (REQ-CH-002).
- [ ] AC4 Three consecutive failed polls set the channel-health failure count and emit `ChannelPollFailures` (REQ-CH-011).
- [ ] AC5 The happy path stays within 28 write units for a single-document file and 15 per document for a 500-document file, plus 2 for each control number, all stages included; the test fails above budget (REQ-TRK-002).
- [ ] AC6 With every message delivered twice, the flows end with the same artifacts, outputs and run counts as with single delivery (NFR-09, REQ-ENG-003).
- [ ] AC7 A polled single-document file with merge `none` uses at most three queue messages from arrival to delivery (REQ-ENG-015).

## Test plan
- Tests in `packages/engine/test/runs/` and `test/budget/` with the memory adapter set, the `localdir` adapter on a temp folder, a fake clock and the memory schedule store.

## Out of scope
- EventBridge Scheduler wiring (WP-602). `node-cron` in the local process (WP-310).

## Size
About 1,000 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
