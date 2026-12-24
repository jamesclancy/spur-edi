# WP-311c: Queued-item safety net (GSI5, CR-035)
Phase: P3 · Packages: packages/tracking (src/keys.ts, src/table.ts, src/codecs/artifact.ts, src/store.ts), packages/ports (src/tracking.ts, contract/tracking.ts), packages/engine (housekeeping, metrics), packages/adapters-aws (tests only), apps/worker (housekeeping options), specs/sections/07-data-model.md, specs/sections/16-non-functional-requirements-and-operations.md · Depends on: WP-311b
Requirements: REQ-TRK-001, REQ-TRK-002, REQ-TRK-003, REQ-TRK-005, REQ-ENG-002, REQ-ENG-003, REQ-ENG-004, REQ-ENG-005, REQ-ENG-009, NFR-09; section 7 artifact item and sparse indexes; section 8 status table ("queued -> processing", "processing -> queued, lease expired (crash recovery)"), "Idempotency and leases"; section 16 "Observability" and "Operations" (every 15 minutes: "expired leases and lost job sends"); CR-035 (approved 2026-12-24, with its Decision); CR-031; Q-293, Q-286 point 2, Q-257; Q-294, Q-295 (this plan)

## Goal
Any writer that moves an item to `queued` and dies before it sends the job, and any job that SQS loses (dead-letter queue, purge), no longer leaves the item `queued` for ever. A fifth sparse index, GSI5, lists `queued` items by their last write. The 15-minute housekeeping pass runs a new queued sweep after the stuck-lease sweep: it pages the 16 GSI5 shards for items older than `STALE_QUEUED_SECONDS` and handles each one the way WP-311b handles an expired lease, claim, send, move, using only status moves the section 8 table already has, so nothing is processed twice. A merge batch's file that waits for its flush is never listed and never sent a job. This package applies CR-035 as approved; it is the only package allowed to make CR-035's edits to the frozen `keys.ts` and `tracking.ts`.

## Inputs
- CR-035 in full: sections 1 to 3, "Allowed moves and idempotency", "Write cost against REQ-TRK-002", "Frozen contracts", "Compatibility" and the Decision (points 1 to 5).
- WP-311b: `CLAIM_SECONDS`, and the claim, send, move order in `packages/engine/src/housekeeping/leases.ts`. Its result type and log line stay as they are.
- `packages/tracking/src/keys.ts` (GSI3: `LEASE_SHARDS`, `leaseShard`, `indexKeys.gsi3`, `indexPk.gsi3`, `parseIndexPk`), `src/table.ts`, `src/codecs/artifact.ts` (GSI keys per status), `src/store.ts` (`listExpiredLeases` over `queryIndex` with `skBelow`).
- `TrackingStore.takeLease`, `transitionStatus` with `expectVersion`; `JobQueue.send` with `delaySeconds`; `chunkJobFor` (WP-302); `queueOfStage` (WP-311).
- `packages/engine/src/metrics.ts` (`METRIC_UNITS`), `packages/engine/src/housekeeping/run.ts` (`every15m`, `HousekeepingDeps`), `apps/worker/src/housekeeping.ts` (`createHousekeeping`, the Lambda entry and the local schedule).
- `packages/tracking/src/write-meter.ts` and the REQ-TRK-002 budget test (`packages/engine/test/budget/`), which count base-table units only.

## Deliverables
1. **Frozen contracts, exactly as CR-035 sections 1 and 2 give them** (additive only):
   - `keys.ts`: `INDEX_NAMES` gains `GSI5`; `QUEUED_SHARDS = 16`, `queuedShard(artifactId)` (the same stable hash as GSI3), `Gsi5Key`, `indexKeys.gsi5(artifactId, updatedAt)`, `indexPk.gsi5(shard)` (`QUEUED#<0..15>`), the `GSI5` case of `ParsedIndexPk`, and `parseIndexPk` for `QUEUED#<0..15>`.
   - `tracking.ts`: `listStaleQueued(shard: RunCounterShard, before: string, page?: KeyPageRequest): Promise<KeyPage<Artifact>>` with CR-035's doc comment.
2. **Tracking store.** `table.ts` defines GSI5 (projection `ALL`, like GSI1 to GSI4). The artifact codec writes the GSI5 keys on every write of a `queued` artifact, with `GSI5SK` from that write's `updatedAt`, and removes them on any other status. It leaves them off a merge batch's file that waits for its flush. SPEC-Q-294: the exclusion is a `counted: false` artifact at stage `translated`; a `counted: false` merged interchange file at `enveloped` (child of the flush) carries the keys. `store.ts` implements `listStaleQueued` like `listExpiredLeases`: a `queryIndex` on GSI5 with `skBelow: before`, oldest first, input validated with Zod (shard 0..15, `before` ISO 8601 UTC, else `CONFIG_INVALID`).
3. **Contract tests** in `packages/ports/contract/tracking.ts`, run against the memory and DynamoDB Local stores, the list from CR-035 section 2:
   - a `queued` artifact created at T is listed with `before` after T and not with `before` at or before T;
   - `takeLease` removes it; `processing -> queued` (lease expired) and `error -> queued` (retry) list it again with the new time;
   - `ok`, `error`, `discarded`, `superseded` and `processing` items are never listed;
   - a `counted: false` file created `queued` at `translated` is never listed (and, per SPEC-Q-294, one at `enveloped` is);
   - items of two tenants are both listed, each with its `tenantId`; a shard outside 0..15 or a non-ISO `before` is `CONFIG_INVALID`; paging with `cursor` returns every item once.
4. **The queued sweep**, `sweepStaleQueued(deps, now, options?)` in `packages/engine/src/housekeeping/`, as CR-035 section 3 gives it: page the 16 shards with `before = now - STALE_QUEUED_SECONDS`; per item, **route** (`queueOfStage`; no queue, as at `sent`, counts `unroutable`, is logged and never sent), **claim** (`takeLease(tenantId, id, { stage: item.stage }, CLAIM_SECONDS)`; null counts `skipped`), **send** (`chunkJobFor` for a chunk artifact, else the stuck-lease sweep's fields; run id from the artifact; batches of at most 10; `delaySeconds` at least `CLAIM_SECONDS + 1` and at most 900; a send that throws leaves the claimed items `processing` under a short lease for the stuck-lease sweep), **move** (`transitionStatus` `processing -> queued` on the claim's version; `CONFLICT` means another writer moved it, leave it). WP-311b's claim, send, move steps become one shared helper used by both sweeps, not two copies.
   - `QueuedSweepResult { resent, skipped, unroutable }`, logged as `housekeeping.queued_swept`.
5. **The age limit** (CR-035 Decision 1). `STALE_QUEUED_SECONDS = 1800` is the value under the `aws` runtime; the Lambda entry passes no override. The sweep takes an optional override (seconds, a positive integer, validated with Zod at the `apps/worker` boundary, else `CONFIG_INVALID`) that only the local runner's housekeeping and tests set. The doc comment states why 1800: over the 900-second SQS delay ceiling plus the 5-minute queue-age alarm.
6. **The pass.** `every15m` runs `sweepStaleQueued` after `sweepExpiredLeases` and before the overdue sweep. Each sweep runs even if another fails; the first error is thrown after all three. `Every15mResult` gains the queued sweep's counts under names that do not collide with the lease sweep's (for example `queuedResent`, `queuedSkipped`, `queuedUnroutable`). `HousekeepingDeps.tracking` gains `listStaleQueued`.
7. **Metric** (CR-035 Decision 4). `METRIC_UNITS` gains `QueuedResent` (`Count`), emitted once per 15-minute pass with the `resent` count, no artifact or tenant dimension. The alarm itself is WP-605's.
8. **Spec text**, applied in this PR as CR-035 and its Decision state:
   - section 7: the index table gains the GSI5 row (`QUEUED#<0..15>`, updatedAt, "Safety-net sweep over items in `queued` whose job may be lost"); REQ-TRK-001 names GSI5 with GSI2 and GSI3 as a system sweep index; REQ-TRK-002 gains the sentence "Index writes fall outside this budget; each change request that adds an index records its index writes (CR-035)."
   - section 16: the metrics list gains `QueuedResent`; the alarms list gains "any item re-sent by the queued safety net (`QueuedResent` above zero)". The Operations line ("expired leases and lost job sends") stays as it is.
9. **Comments and markers.** Update the doc comments in `packages/engine/src/runs/bulk.ts` and `packages/engine/src/housekeeping/` that say a process death between a move to `queued` and the send is not repaired. Document in the sweep's doc comment that items written before GSI5 existed are found only after their next write (CR-035 Decision 5).
10. **Adapters.** `packages/adapters-aws` tests that list the table's indexes include GSI5 (the local bootstrap builds the table from `table.ts`; no source change expected). If the memory item table needs a change to emulate GSI5, it is in scope only as far as `table.ts` drives it.

## Acceptance criteria
- [ ] AC1 The `keys.ts` and `tracking.ts` changes match CR-035 sections 1 and 2 exactly, and every contract test listed in Deliverable 3 passes against the memory and DynamoDB Local stores (CR-035, REQ-TRK-001, REQ-TRK-003).
- [ ] AC2 A bulk retry whose process is killed after moving its roots to `queued` and before the send has every root processed to `ok` exactly once after `STALE_QUEUED_SECONDS`, with exact run counts and no duplicate children (Q-293, REQ-ENG-004, REQ-ENG-005, REQ-TRK-003, NFR-09). SPEC-Q-295: the run, left open because the process died before `sealRun`, stays `running`; the test asserts that.
- [ ] AC3 The same for a reprocess run killed between the creation of its `queued` roots and the send (Q-293, SPEC-Q-295).
- [ ] AC4 An inbound file created `queued` by ingest whose process job is lost is processed to `ok` once after `STALE_QUEUED_SECONDS`, and its run completes when it is not open (CR-035 Problem item 3, REQ-ENG-005).
- [ ] AC5 A job lost after a released lease (the item went back to `queued` before a redelivery that never comes, as with a dead-letter or purged message) is re-sent and the item is processed once (CR-035 Problem item 4).
- [ ] AC6 Two overlapping queued sweeps send each stale item exactly once; the other counts it `skipped` (REQ-ENG-003).
- [ ] AC7 An original job that was only late and arrives (a) while the sweep holds its claim, or (b) after the sweep's move, together with the sweep's job processes the item exactly once (REQ-ENG-003, CR-035 "No double processing").
- [ ] AC8 Crash injection at each row of CR-035's "The sweep dies or fails" table (before the claim, after the claim and before or during the send, after the send and before the move, after the move) still ends with the item processed to `ok` once (CR-035, NFR-09).
- [ ] AC9 An item `queued` for less than `STALE_QUEUED_SECONDS`, and an item whose job chain is alive (a deliver backoff or a window re-delay that refreshes `updatedAt`), are never claimed (CR-035 "The age limit").
- [ ] AC10 A merge batch's file waiting `queued` for its flush is never listed and never sent a job, under `per-run` and `window`, also after `STALE_QUEUED_SECONDS` (CR-035 Decision 3). Per SPEC-Q-294, a merged interchange file at `enveloped` whose deliver job is lost is re-sent and delivered.
- [ ] AC11 A stale item at a stage no queue serves is counted `unroutable`, logged, left `queued` and never sent.
- [ ] AC12 A send that throws leaves the claimed items `processing` under a short lease, and the stuck-lease sweep re-sends them once that lease expires (CR-035 section 3 step 3).
- [ ] AC13 `STALE_QUEUED_SECONDS` is 1800 under the `aws` runtime and cannot be overridden by the Lambda entry; the local runner and tests can set it lower; a value that is not a positive integer is `CONFIG_INVALID` (CR-035 Decision 1).
- [ ] AC14 The 15-minute pass runs the lease, queued and overdue sweeps, each even when another fails, emits `QueuedResent` with the `resent` count, and logs `housekeeping.queued_swept` (CR-035 Decision 4, section 16).
- [ ] AC15 The REQ-TRK-002 budget test passes unchanged: GSI5 adds no base-table write on the happy path (CR-035 "Write cost", Decision 2).
- [ ] AC16 WP-311 and WP-311b acceptance criteria still pass.
- [ ] AC17 Sections 7 and 16 carry the text of Deliverable 8.

## Test plan
- Contract tests as in Deliverable 3, named with `CR-035` and the REQ id, for example `CR-035 REQ-TRK-001 listStaleQueued lists items of every tenant with their tenantId`.
- Unit tests in `packages/tracking/test/` for `queuedShard`, `indexKeys.gsi5`, `indexPk.gsi5`, `parseIndexPk` round trips, and the codec's GSI5 keys per status and per `counted`/stage (SPEC-Q-294).
- Engine tests in `packages/engine/test/housekeeping/` with the memory tracking store (GSI5 emulation), a fake clock, a memory queue that honours `delaySeconds`, and crash injection between claim, send and move (the WP-311b harness). Scenario tests for bulk retry, reprocess and ingest kill points use the existing `packages/engine/test/runs/` and receive harnesses.
- `packages/adapters-aws` bootstrap test lists five indexes.

## Out of scope
- Repairing a lost flush job for a merge batch (CR-035 Decision 3): WP-306c.
- Sealing bulk runs before their sends, or any other change to run sealing (Q-295).
- The CDK table and IAM (WP-601, WP-602) and the `QueuedResent` alarm and runbook (WP-605); this package only emits the metric and records the alarm in section 16.
- Any frozen-contract change beyond CR-035 sections 1 and 2; any new status move.
- Backfilling items written before GSI5 existed (CR-035 Decision 5).

## Size
About 600 changed lines with tests (CR-035), plus a few lines of spec text.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
