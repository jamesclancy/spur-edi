# WP-306b: Merge batches and the flush job (`per-run`, `window`)
Phase: P3 · Packages: packages/engine (envelope, flush) · Depends on: WP-306, WP-309
Requirements: REQ-ENG-040..047, REQ-ENV-003, REQ-TRK-003; section 8 stage 4 (merge policies), "Physical jobs" (`flush`); section 7 merge batch and merge member items; section 20 risk "Merge-per-run correctness under concurrency"

## Goal
Outbound legs with merge policy `per-run` or `window` collect serialized documents into merge batches instead of writing one file each. The envelope step adds the document to the open batch for its merge key (leg, receiving partner, editype and message type, and the run for `per-run`) as a merge member pointing at its serialized record in the chunk object. A `per-run` batch is flushed once the run's pending count reaches zero; a `window` batch is flushed when the delayed flush message sent with its first member arrives. The flush job closes the batch (`open` to `flushing` to `flushed`), reads every member, writes one interchange with fresh control numbers and correct counts, creates the outbound file artifact at `enveloped` and sends one deliver job. Concurrent envelope steps and duplicate flush messages never lose or duplicate a member.

## Inputs
- Section 8 stage 4 and the `flush` job; section 7 merge batch (`T#<t>#MB#<mergeKey>` / `B#<batchId>`) and member items; `TrackingStore.openMergeBatch`, `addMergeMember` (idempotent per artifact), `listMergeMembers`, `closeMergeBatch`, `getRunCounts`.
- WP-306 serialization, envelope writers and control numbers; WP-309 run counters and run completion (the signal for `per-run`); WP-301 engine handler registry (the `flush` queue).
- `MergePolicy` (`window.windowSeconds` up to 86,400). The queue's maximum delay is 900 s (`JobQueue` port), so longer windows re-delay in steps.

## Deliverables
- Merge-key derivation (documented; deterministic), batch ids by UUIDv5.
- Envelope step for merging legs: serialize the document body, store it as an `output` record in the chunk object, add the member, and for the first member of a `window` batch send a delayed flush job.
- `flush` stage handler. The job message needs an artifact to lease (REQ-ENG-002, REQ-ENG-003): when a batch opens, the outbound `file` artifact is created `queued` and `counted: false` (CR-031, so the run does not wait for its own merged file) with an id derived from the merge key and batch id, and the flush job names it. The handler takes that lease, closes the batch to `flushing`, pages through members, writes one interchange for EDI editypes (for other editypes, the form the editype's codec writes for several documents; if a codec has none, raise a question rather than invent one), allocates control numbers, writes once under `out/`, completes the file artifact at `enveloped`, closes the batch to `flushed` and sends the deliver job.
- Run-completion hook: when a run's pending count reaches zero, send flush jobs for its `per-run` batches. It is the hook of WP-309's completion check, runs before `completeRun`, and must be safe to repeat (CR-031).

## Acceptance criteria
- [ ] AC1 A run of 50 documents on a `per-run` leg produces exactly one outbound file holding all 50 in one interchange with the right counts, sent once the run's pending count is zero (section 18 minimum "`per-run` correct").
- [ ] AC2 A `window` leg of 60 s collects documents from two runs into one file flushed when the delayed message arrives; a window over 900 s is honoured through re-delays (section 18 minimum "`window` correct").
- [ ] AC3 Under concurrency (20 parallel envelope steps adding to one batch, plus a duplicated flush message), the file holds each member exactly once (section 18 minimum "correct under concurrency", section 20 risk).
- [ ] AC4 A flush crashed after `flushing` and re-run produces one file with the same control numbers (REQ-ENG-005, REQ-ENV-003).
- [ ] AC5 A member added after its batch moved to `flushing` goes to a new open batch, never lost (section 7 merge batch status).
- [ ] AC6 The run counter shards are summed on read and stay correct under 16 parallel updaters (REQ-TRK-003).

## Test plan
- Unit tests in `packages/engine/test/merge/` with the memory adapter set and a fault-injecting queue that duplicates and reorders flush messages.

## Out of scope
- Delivery (WP-307). Scheduling (WP-309b).

## Size
About 1,200 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
