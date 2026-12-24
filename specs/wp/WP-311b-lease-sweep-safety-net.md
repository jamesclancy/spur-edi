# WP-311b: No `queued` item without a job after a stuck-lease sweep dies (Q-286 point 2)
Phase: P3 · Packages: packages/engine (housekeeping) · Depends on: WP-311
Requirements: REQ-ENG-003, REQ-ENG-005, NFR-09; section 7 GSI3; section 8 status table ("processing -> queued, lease expired (crash recovery)"), "Idempotency and leases"; Q-286 point 2 (decided 2026-12-24), Q-257; Q-293 (this plan)

## Goal
The stuck-lease sweep (`sweepExpiredLeases`, WP-311) moves an expired item `processing -> queued`, which takes it out of GSI3, and then sends its job. If the sweep process dies between the two, the item is `queued` with no job and no later sweep finds it (Q-286 point 2). The spec owner decided not to accept that window. This package closes it. Every item the sweep picks up either gets its job or stays findable in GSI3 until a later sweep sends it. It uses only methods the frozen `TrackingStore` and `JobQueue` already have, so it needs no change request.

## Inputs
- `packages/engine/src/housekeeping/leases.ts`: `sweepExpiredLeases`, `sweepPage`, `requeue` (`transitionStatus` from `processing` to `queued` on the version read), `send` (batches of 10; on a failed send, items take a 1-second lease again with `takeLease`, which puts them back in GSI3).
- `TrackingStore.takeLease(tenantId, id, { stage }, leaseSeconds)`. It succeeds when status is `queued`, or `processing` with `leaseUntil` before now. It sets `status = processing`, a new `leaseUntil` and the GSI3 keys, bumps `version` and does not change `attempt`. `transitionStatus` with `expectVersion`. `listExpiredLeases(shard, before, page)`.
- `JobQueue.send(queue, jobs, { delaySeconds })`.
- REQ-ENG-003: a handler takes its lease where status is `queued` or the lease has expired. A failed condition is a duplicate delivery, which is acknowledged and dropped.

## Deliverables
Claim first, send second, move last, so that no point of the sweep leaves an item outside GSI3 without a job:
1. **Claim.** For each expired item, `takeLease` with a claim lease of `CLAIM_SECONDS` (a named constant, suggested 60). The item stays `processing` and in GSI3. Of two overlapping sweeps only one claim succeeds, because the second sees a lease that has not expired. A failed claim counts as `skipped`.
2. **Send.** Send the job (rebuilt as today, with `chunkJobFor` for chunk artifacts) with `delaySeconds` of at least `CLAIM_SECONDS + 1`, within the SQS maximum of 900. If the sweep dies before or during the send, the claim expires and the next sweep finds the item in GSI3.
3. **Move.** After the send, move `processing -> queued` on the claim's version (the status-table move, section 8). The delayed job then takes a `queued` item. If the sweep dies before the move, the job arrives after the claim has expired and takes the lease under REQ-ENG-003's expired-lease rule. If another writer moved the item first (`CONFLICT`), leave it.
- A send that throws keeps today's repair: the batch's items keep or retake a short lease and stay in GSI3.
- `LeaseSweepResult` keeps `requeued`, `skipped` and `unroutable` with the same meaning. The log line `housekeeping.leases_swept` is unchanged.
- Remove the `SPEC-Q-286` marker for point 2 in `packages/engine/src/housekeeping/` (point 1 is separate) and update the doc comments, including the one on `send` that says a crash between move and send is not repaired.
- The `delaySeconds` adds at most `CLAIM_SECONDS + 1` seconds to crash recovery, against a 15-minute sweep. Note it in the doc comment.

## Acceptance criteria
- [ ] AC1 A sweep that dies after claiming an item and before sending its job leaves the item `processing` in GSI3. The next sweep after `CLAIM_SECONDS` finds it, sends its job, and the item is processed to `ok` once (Q-286 point 2, REQ-ENG-005, NFR-09).
- [ ] AC2 A sweep that dies after sending and before the move leaves the item `processing`. The delayed job arrives after the claim expired, takes the lease and processes the item to `ok` once, with no duplicate children (REQ-ENG-003, REQ-ENG-004).
- [ ] AC3 A sweep that completes leaves the item `queued`, and its delayed job processes it (section 8 status table).
- [ ] AC4 Two overlapping sweeps send each expired item exactly once (WP-311 AC2 still holds).
- [ ] AC5 An item whose lease has not expired is left alone, and a redelivered original job that takes the lease before the sweep claims makes the sweep skip it.
- [ ] AC6 WP-311 AC1, AC4 and AC4a still pass (stuck leases, lost sends, chunk jobs).
- [ ] AC7 A failed send still puts the batch's items back in GSI3 for the next sweep.

## Test plan
- Unit tests in `packages/engine/test/housekeeping/` with the memory tracking store (GSI3 emulation), a fake clock, a memory queue that honours `delaySeconds`, and crash injection between claim, send and move (WP-301 crash hooks or a throwing adapter proxy).
- Test names carry the ids, for example `Q-286 REQ-ENG-005 AC1 a sweep killed after its claim leaves the item for the next sweep`.

## Out of scope
- Other places that can leave an item `queued` without a job when a process dies (for example a bulk run between its `queued` move and its send, `packages/engine/src/runs/bulk.ts`). A general net, such as a sparse index of old `queued` items, needs a frozen `keys.ts` change and a CR. Q-293 asks whether it is wanted.
- The daily retention counts (Q-286 point 1).
- Any change to `packages/ports/src`, `packages/tracking/src/keys.ts` or the status table.

## Size
About 400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
