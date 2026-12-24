# WP-306e: Merge batch cap in documents and bytes (CR-040)
Phase: P3 · Packages: packages/domain (`src/config/route.ts`), packages/engine (`src/envelope/merge.ts`, `src/envelope/step.ts`, `src/flush/` only where a capped batch's flush is sent) · Depends on: WP-322, WP-306b, WP-306c, WP-306d, WP-315
Requirements: REQ-ENG-040..047, REQ-ENG-005, REQ-ENG-015, REQ-TRK-002, NFR-06; section 8 stage 4 as amended by CR-040; CR-040 section 1, option B, and its Decision (open points 1, 3 and 4); Q-009, Q-282; review finding R-04 (part)

## Goal
A `per-run` or `window` merge batch never grows past a size that the flush can handle. The join counts documents and bytes through the store (WP-322). A document that would take the batch over `maxDocuments` or `maxBytes` closes the batch, the closed batch is flushed at once, and the document joins the next generation of the same slot. One merge key may therefore produce several outbound files in one run or window. A single document larger than `maxBytes` fails with `FILE_TOO_LARGE`.

## Inputs
- Section 8 stage 4 as amended by WP-322 (CR-040 section 1). Defaults 5,000 documents and 40 MB (CR-040 open point 1); split, not fail (open point 4); a batch closed by the cap is flushed before its run completes, and the run's last batch is flushed by the completion check as today (open point 3).
- `packages/domain/src/config/route.ts`: `mergePolicySchema` (`none`, `per-run`, `window` with `windowSeconds`), `MAX_MERGE_WINDOW_SECONDS`.
- `packages/engine/src/envelope/merge.ts`: `commitMerges` (groups built with an array copy per item, `[...(groups.get(key) ?? []), merge]`), `join` (slot, generation, `openMergeBatch`, links first, then `addMergeMember` in slices of `MEMBER_BATCH`, refused members retried on the next generation), `ensureFile` (the batch file, the window's delayed flush job, the `per-run` run index member).
- `packages/engine/src/flush/stage.ts`: a batch that is not `open` is flushed without the window wait or the WP-306c run check. `flush/run.ts` (the run completion hook), `flush/overdue.ts` and `housekeeping/flushes.ts` (the lost-flush sweep, `flushDue`).
- WP-322: `MergeBatch.bytes`, `MergeMember.size`, and the join already passing `size`.
- Q-447 (raised with this plan): the port cannot refuse an add that would pass the cap, so concurrent joins can overshoot it. This package builds the conservative reading recorded there.

## Deliverables
1. **Policy.** `mergePolicySchema` gains optional `maxDocuments` (integer, 1 to 5,000) and `maxBytes` (integer, 1 to 41,943,040) on `per-run` and `window`. The platform defaults `MAX_MERGE_DOCUMENTS = 5_000` and `MAX_MERGE_BYTES = 40 * 1024 * 1024` live next to `MAX_MERGE_WINDOW_SECONDS`. A leg may set lower values only. A bundle or a leg without the keys means the defaults.
2. **Cap at the join.**
   - A serialized document larger than the leg's `maxBytes` never joins. Its outbound document ends in `error` with `FILE_TOO_LARGE`, and the other documents of the job go on.
   - `join` takes the documents of one merge key in input order. It reads the batch's `memberCount` and `bytes` and adds the documents that fit. When the next document would pass either limit, or the batch has reached `maxDocuments`, it closes the batch (`open` to `flushing`) and sends that batch's flush job with no delay. The documents that did not fit go to generation `n + 1`, as refused members do today. Batch ids stay UUIDv5 of merge key, slot and generation, so the rule is deterministic, and a re-run finds every document that already joined in the batch it joined (`mergedDocuments`).
   - A join that meets a batch closed by another job's cap moves on to the next generation, as it does for a `flushing` batch today.
   - Concurrent joins (Q-447): each join checks against the counts it read and closes the batch as soon as it sees it full. A batch can end above its limits by what concurrent joins added between their reads. The flush of WP-306f checks the written file against the 50 MB file cap.
3. **Flush of a capped batch.** The flush job sent by the cap finds the batch `flushing` and flushes it at once, under `per-run` before its run completes. WP-306c's rule stays true, because a capped batch is no longer `open`. The window's delayed flush job, the run completion hook and the lost-flush sweep may also reach a capped batch later; each finds it `flushing` or `flushed` and does nothing twice.
4. **Plain fix.** The array copy per item in `commitMerges` is replaced by an append (R-04, quadratic copies).

## Acceptance criteria
- [ ] AC1 With `maxDocuments: 3`, a job of 7 documents for one merge key gives three batches of 3, 3 and 1 documents in generations 0, 1 and 2. Generations 0 and 1 are `flushing` with a flush job sent at once, and generation 2 stays `open` (CR-040 section 1).
- [ ] AC2 Re-running the same job after a crash, at any step of the join, puts every document in the same batch as the first run, and no document is in two batches (REQ-ENG-005, CR-040 section 5).
- [ ] AC3 With `maxBytes: 1000` and documents of 400 bytes, each batch holds 2 documents. Each merged file is at most `maxBytes` plus its envelope segments (CR-040 section 5).
- [ ] AC4 A single document of `maxBytes + 1` bytes ends in `error` with `FILE_TOO_LARGE` and joins no batch. The other documents of the job merge normally (CR-040 section 1).
- [ ] AC5 `per-run`: a batch closed by the cap is flushed and its file reaches `enveloped` while the run is still `running`. The run's last open batch is flushed only after the run's completion check, as before (CR-040 open point 3, WP-306c).
- [ ] AC6 `window`: a batch closed by the cap is flushed before its window ends. The window's delayed flush job, arriving later, changes nothing. A new document in the same slot joins the next generation, whose own delayed flush job runs at the window's end.
- [ ] AC7 Under concurrency, two process jobs that join the same `per-run` key at the same time with `maxDocuments: 10` and 8 documents each leave every document in exactly one batch, every batch flushed once, and no batch above 10 plus the documents of the other job (Q-447). WP-306 minimum: `none`, `per-run` and `window` stay correct under concurrency.
- [ ] AC8 Merge policy `none` and the REQ-ENG-015 fast path are unchanged: the existing fast-path and queue-count tests pass.
- [ ] AC9 `mergePolicySchema` accepts the keys within limits, refuses `maxDocuments: 5001`, `maxBytes: 41943041`, 0 and fractions with a field error, and refuses the keys on `none`. A config bundle with a leg that sets them round-trips (Q-009).
- [ ] AC10 The write budget test (REQ-TRK-002) still passes; a capped batch adds only its batch item, its file artifact and its flush job per extra generation (CR-040 "Write cost").

## Test plan
- Engine tests with the memory adapter set and small caps for AC1 to AC7; the existing budget and fast-path tests for AC8 and AC10; domain schema tests for AC9.
- Test names carry the ids, for example `CR-040 REQ-ENG-040 a full batch closes and the next document joins generation 1`.

## Out of scope
- Range allocation in the flush, the flush's file-size check and the flush's array copy (WP-306f).
- Showing or editing `maxDocuments` and `maxBytes` in the console route form. The CR does not require it. Follow-up: check that `apps/web/src/lib/routing-forms.ts` keeps keys it does not show when it saves a leg.
- Typed fields for the cap in `apps/api/schema.graphql` (`mergePolicy` stays `JSON`).
- A leg setting `onFull: 'error'` (CR-040 open point 4, rejected alternative).

## Size
About 700 to 1,000 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
