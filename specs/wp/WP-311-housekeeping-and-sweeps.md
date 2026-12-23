# WP-311: Housekeeping and sweeps
Phase: P3 · Packages: packages/engine (housekeeping), apps/worker (housekeeping entry and local schedule) · Depends on: WP-309, WP-308b, WP-301b
Requirements: REQ-ENG-005, REQ-ACK-004, REQ-BLOB-003, NFR-09; section 7 GSI2 and GSI3; section 16 "Operations" (housekeeping every 15 minutes and daily); section 4 Lambda `housekeeping`; Q-257

## Goal
A housekeeping job runs every 15 minutes and repairs what crashes leave behind. The stuck-lease sweep reads GSI3 for `processing` items whose lease has expired, moves them back to `queued` (crash recovery) and re-sends their job (REQ-ENG-005). The overdue-acknowledgement sweep (WP-308b's `sweepOverdueAcks`) runs in the same job. Lost job sends are found and re-sent as Q-257 decides. A daily pass reports retention state as Q-257 decides. `apps/worker` gets the `housekeeping` Lambda entry and the local schedule.

## Inputs
- Section 7 GSI3 (`PROC#<0..15>`, `leaseUntil`) and GSI2; section 8 status table (`processing -> queued`, "Lease expired (crash recovery)"); section 16 operations.
- `TrackingStore.listExpiredLeases(shard, before)`, `transitionStatus`; WP-301 `sendJobs`; WP-308b `sweepOverdueAcks`.
- Q-257: how "lost job sends" are detected with no index over `queued` artifacts, and what the daily retention check does. Conservative reading until answered: lost sends are covered only where a lease exists (the stuck-lease sweep); the daily pass only logs counts and does not delete (retention is enforced by S3 lifecycle, DynamoDB TTL and the index lifecycle policy). Mark the code `// SPEC-Q-257`.

## Deliverables
- `sweepExpiredLeases(now)`: pages the 16 GSI3 shards, moves each expired item `processing -> queued` with its version, and re-sends one job per item at its stage, batched; idempotent across overlapping runs.
- `runHousekeeping(kind)`: `every15m` (expired leases, overdue acknowledgements, lost sends per Q-257) and `daily` (per Q-257); structured logs with counts.
- `apps/worker/src/lambda/housekeeping.ts` and two schedules in the local runner's scheduler.

## Acceptance criteria
- [ ] AC1 A process job killed after taking its lease is found once the lease expires, requeued and completed, with no duplicate children (section 18 minimum "stuck leases", REQ-ENG-005, NFR-09).
- [ ] AC2 An item whose lease has not expired is left alone; two overlapping sweeps re-send each expired item once (REQ-ENG-003).
- [ ] AC3 The 15-minute job runs the overdue sweep and marks due items `overdue` (section 18 minimum "overdue acks", REQ-ACK-004).
- [ ] AC4 Lost sends are handled per Q-257's decision, or, under the conservative reading, an artifact left `processing` by a crash between the parent flip and the job send is recovered through its lease (section 18 minimum "lost sends").
- [ ] AC5 The daily job runs and logs its counts without deleting anything (Q-257 conservative reading, REQ-BLOB-003).

## Test plan
- Unit tests in `packages/engine/test/housekeeping/` with the memory tracking store (GSI3 emulation), crash injection from WP-301 and a fake clock.

## Out of scope
- Alarms and runbooks (WP-605). Retention configuration per tenant.

## Size
About 700 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
