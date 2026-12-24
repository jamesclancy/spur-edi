# WP-306c: Lost flush jobs for merge batches are repaired (CR-035 Decision 3)
Phase: P3 · Packages: packages/engine (flush, envelope/merge, housekeeping), packages/tracking (src/keys.ts, src/codecs/artifact.ts, src/store.ts; CR-036), packages/ports (src/tracking.ts, contract/tracking.ts; CR-036), specs/sections/07-data-model.md · Depends on: WP-306b, WP-311c (this package applies CR-036 itself)
Requirements: REQ-ENG-002, REQ-ENG-003, REQ-ENG-005, REQ-ENG-040..047, REQ-ENV-003, REQ-TRK-003, NFR-09; section 7 merge batch item (status `open`, `flushing`, `flushed`; `flushAt`); section 8 stage 4 ("a flush job later joins the batch once the run's pending count reaches zero or the window's delayed message arrives"), "Physical jobs" (`flush`), status table; section 16 "Operations" (every 15 minutes: "lost job sends"); CR-035 Decision 3; CR-036 (the `MERGEQ#` family and `listStaleMergeFiles`); CR-031 ("Completing a run"); Q-294, Q-296 (decided 2026-12-24)

CR-036 was approved on 2026-12-24. The spec owner decided Q-296 on 2026-12-24 for a second key family in GSI5. CR-036 gives it, and this package applies it as its first deliverable; the CR's Decision, once written, overrides anything here that differs.

## Goal
A merge batch whose flush job was lost is flushed anyway, and never early. Today a `window` batch's file waits `queued` for the delayed flush job sent when the batch opened, and a `per-run` batch's file waits for the flush job the run's completion check sends before `completeRun` (WP-306b, CR-031). If that message is lost (dead-letter queue, purge), the batch stays open, its file stays `queued`, and its documents are never sent; CR-035 keeps these files out of GSI5 on purpose, because a flush sent early closes an open `per-run` batch before its run ends. This package adds (1) a guard in the flush stage so that no flush job, from any sender, closes an open `per-run` batch while its run may still add documents, (2) the rules that say when a waiting batch's flush is overdue, and (3) a 15-minute sweep that lists waiting batch files with `listStaleMergeFiles` (CR-036) and re-sends overdue flush jobs with WP-311c's claim, send, move helper.

## Inputs
- WP-306b and its code: `packages/engine/src/envelope/merge.ts` (`mergeKeyOf`, `batchIdOf`, `mergeFileIdOf`, `runIndexOf`, `batchRefOf`, the `MERGE_BATCH` event and `MergeBatchRef`, `ensureFile`: a `window` file's delayed flush job, or a `per-run` file's run index entry, goes before the event), `packages/engine/src/flush/stage.ts` (`flush`: a `window` batch still before `flushAt` is re-delayed in steps of at most 900 s; a file that names no batch is re-delayed up to `NO_BATCH_ATTEMPTS`), `packages/engine/src/flush/run.ts` (`flushRunBatches`), `packages/engine/src/runs/complete.ts` (`checkRun`).
- `TrackingStore`: `getArtifact`, `listEvents`, `getMergeBatch`, `getRun`, `getRunCounts` (with `snapshot`), `takeLease`, `transitionStatus`. CR-031: only a snapshot with `pending` 0 on a run that is not open proves the run has no work left; a retried artifact moves to the retry's run, so a completed run's counts never rise again.
- WP-311c: the shared claim, send, move helper, `CLAIM_SECONDS`, `STALE_QUEUED_SECONDS` and its local override, and the `every15m` pass.
- CR-036 in full (sections 1 to 3, "Idempotency", "Write cost", "Frozen contracts", "Compatibility" and its Decision once approved), and the decisions on Q-294 and Q-296.
- WP-311c's CR-035 code: `QUEUED_SHARDS`, `queuedShard`, `Gsi5Key`, `indexKeys.gsi5`, the artifact codec's GSI5 rule, `listStaleQueued` in `store.ts`, and its contract tests.

## Deliverables
0. **CR-036, exactly as its sections 1 to 3 give it** (additive on top of CR-035). `keys.ts`: `indexKeys.gsi5Merge`, `indexPk.gsi5Merge` (`MERGEQ#<0..15>`), `parseIndexPk` for `MERGEQ#<0..15>`, and the `family` field of the `GSI5` cases of `ParsedIndexPk` (or CR-036's alternative, if its Decision chooses that). `tracking.ts`: `listStaleMergeFiles(shard: RunCounterShard, before: string, page?: KeyPageRequest): Promise<KeyPage<Artifact>>` with CR-036's doc comment. The artifact codec gives a `queued`, `counted: false` artifact at stage `translated` the `MERGEQ#` keys instead of none; every other `queued` artifact keeps the `QUEUED#` keys (Q-294). `store.ts` implements `listStaleMergeFiles` like `listStaleQueued`, input validated with Zod (shard 0..15, `before` ISO 8601 UTC, else `CONFIG_INVALID`). The contract and unit tests of CR-036 section 3. Section 7's index table gains the `MERGEQ#` row of CR-036 section 1. This package is the only one allowed to make CR-036's edits to the frozen `keys.ts` and `tracking.ts`.
1. **Per-run guard in the flush stage.** When the batch is `open` and its policy is `per-run`, the flush continues only if the batch's run (the file's `runId`) is no longer `running`, or is `running`, not `open`, and a snapshot of its counts shows `pending` 0 (the proof `checkRun` uses before it sends the run's flush jobs, CR-031). Otherwise the stage leaves the batch `open` and requeues the file with the longest delay (`MAX_JOB_DELAY_SECONDS`, attempt unchanged), as the `window` re-delay does. A batch that is `flushing` or `flushed` is never held back: it is closed, so no member can join it. The `window` rule (re-delay until `flushAt`) is unchanged.
2. **Overdue rule**, a pure function in `packages/engine/src/flush/` with the file, its `MergeBatchRef`, its batch, its run (for `per-run`) and `now`, returning due or the reason it is not. A batch's file (`queued`, `counted: false`, stage `translated`) is overdue only if its last write is older than `STALE_QUEUED_SECONDS` (so any live job chain, which refreshes `updatedAt`, keeps it out) and:
   - the batch is `flushing` or `flushed` (a flush started and its job was lost); or
   - the batch is `open`, policy `window`, and `now` is at least `flushAt + STALE_QUEUED_SECONDS`; or
   - the batch is `open`, policy `per-run`, and the run's status is `ok` or `error` with `endedAt` at least `STALE_QUEUED_SECONDS` before `now` (completed; its completion check sent the flush job before `completeRun`, so that job was lost). The file's own `updatedAt` dates from the batch's opening, so the run's end is what keeps an in-flight completion flush from being re-sent needlessly.
   An open `per-run` batch whose run is still `running` is never due, whatever its age, even if its counts read zero: the run's own completion check flushes it (CR-031).
   A file with no `MERGE_BATCH` event, or whose batch or run does not exist, is never due: it is counted `unknown` and logged (a redelivered envelope job writes the event; the flush stage reports a missing batch).
3. **Repair of one file**, `repairFlush(deps, file, now)`: reads the event, batch and run, applies the rule, and when due re-sends the flush job through WP-311c's helper (queue `flush`, stage `translated`, run id from the artifact, `delaySeconds` at least `CLAIM_SECONDS + 1`). The claim is conditional on `queued` at `translated`, so a flush job that arrives at the same time wins or loses cleanly (REQ-ENG-003).
4. **The sweep**, `sweepLostFlushes(deps, now)`, run by `every15m` after the queued sweep; each sweep in the pass runs even if another fails. It pages the 16 `MERGEQ#` shards with `listStaleMergeFiles(shard, now - STALE_QUEUED_SECONDS, page)`, applies `repairFlush` to each listed file (a listed file whose re-read shows it is no longer `queued` at `translated` counts `skipped`), and logs `housekeeping.flushes_swept` with `{ resent, skipped, notDue, unknown }`. `Every15mResult` gains those counts under non-colliding names.
5. Doc comments in `merge.ts`, `flush/run.ts` and `flush/stage.ts` say what repairs a lost flush job and that the flush stage holds back an early `per-run` flush.

## Acceptance criteria
- [ ] AC0 The `keys.ts` and `tracking.ts` changes match CR-036 sections 1 and 2, every CR-036 contract test passes against the memory and DynamoDB Local stores, WP-311c's contract tests still pass (a batch file is never listed by `listStaleQueued`), and the REQ-TRK-002 budget test passes unchanged (CR-036, REQ-TRK-001, REQ-TRK-002, REQ-TRK-003).
- [ ] AC0a The sweep lists its candidates with `listStaleMergeFiles` only; a batch file younger than `STALE_QUEUED_SECONDS` is not listed, and a counted `queued` item or a merged file at `enveloped` is never handled by this sweep (CR-036, Q-294).
- [ ] AC1 A `window` batch whose delayed flush job is lost is flushed by the sweep once `now` passes `flushAt + STALE_QUEUED_SECONDS`, into one interchange holding every member once, and the merged file is delivered (CR-035 Decision 3, section 8 stage 4, REQ-ENG-040..047).
- [ ] AC2 Before that time, the sweep sends nothing for it, also when its window is over 900 s and its re-delay chain is alive.
- [ ] AC3 A `per-run` batch whose run completed and whose flush job (sent by the completion check) was lost is flushed by the sweep once the run ended more than `STALE_QUEUED_SECONDS` ago, holding every member of the run once (CR-031, section 18 minimum "`per-run` correct").
- [ ] AC4 An open `per-run` batch whose run is `running` is never sent a flush job by the sweep, at any age, including a run that is `open`, a run with `pending` above zero, and a run whose plain count read shows zero.
- [ ] AC5 A flush job that reaches an open `per-run` batch while its run is `running` and either `open` or with snapshot `pending` above zero leaves the batch `open`, flushes nothing and requeues the file; a document that finishes later still joins that batch, and the run's completion flushes it with every member (section 8 stage 4, CR-031).
- [ ] AC6 The normal paths are unchanged: WP-306b AC1 to AC5 still pass, including the completion hook's flush sent while the run is `running`, not `open`, at snapshot zero.
- [ ] AC7 A batch left `flushing` with its file `queued` and its job lost is flushed by the sweep with the same control numbers a first flush would have used (REQ-ENG-005, REQ-ENV-003).
- [ ] AC8 Two overlapping sweeps, or a sweep and a late original flush job, flush the batch exactly once: one interchange, one merged file, one deliver job (REQ-ENG-003, section 20 risk "Merge-per-run correctness under concurrency").
- [ ] AC9 A batch file with no `MERGE_BATCH` event, or whose batch or run cannot be read, is counted `unknown`, logged and left as it is.
- [ ] AC10 Crash injection at claim, send and move in `repairFlush` ends with the batch flushed once (NFR-09, CR-035 "The sweep dies or fails").

## Test plan
- Contract tests from CR-036 section 3 in `packages/ports/contract/tracking.ts`, named with `CR-036` and the REQ id; unit tests in `packages/tracking/test/` for the `MERGEQ#` keys, `parseIndexPk` and the codec rule per status, `counted` and stage.
- Unit tests in `packages/engine/test/merge/` and `packages/engine/test/housekeeping/` with the memory adapter set, a fake clock, a memory queue that honours `delaySeconds` and can drop a chosen message (the lost job), the fault-injecting queue of WP-306b, and the WP-311c crash harness.
- The overdue rule gets a table test over batch status, policy, run status and `open`, snapshot counts, `flushAt` and `updatedAt`.
- Test names carry the ids, for example `CR-035 REQ-ENG-003 AC4 the sweep never flushes an open per-run batch of a running run`.

## Out of scope
- Any frozen-contract change beyond CR-036 sections 1 and 2; a new GSI or any change to `table.ts`.
- Items other than a batch's waiting file (WP-311c), and the merged interchange file at `enveloped` (WP-311c, Q-294).
- A metric or alarm for re-sent flush jobs, unless CR-036's Decision asks for one (its open point 3).
- Changes to merge keys, batch ids, window slots or the run index.

## Size
About 700 changed lines with tests: about 500 for the guard, the rule, the repair and the sweep, and about 200 for CR-036.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
