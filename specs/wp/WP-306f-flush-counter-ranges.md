# WP-306f: The flush takes control numbers as ranges, and checks the file cap (CR-040)
Phase: P3 · Packages: packages/engine (`src/flush/stage.ts`, and the stage's wiring of the file cap) · Depends on: WP-322, WP-306d, WP-306e
Requirements: REQ-CNT-001 as amended, REQ-ENV-003, REQ-ENG-005, REQ-TRK-002, NFR-06; CR-040 sections 2 and 5 and its Decision; Q-274, Q-335, Q-447; review finding R-04 (part)

## Goal
Flushing a merge batch costs a fixed number of counter calls, whatever its size. The flush takes one range per level and key (ST02 or UNH 0062 for all documents, GS06 for all groups, plus the single interchange number) instead of one awaited allocation per document. The flush no longer copies an array per document, and it refuses to write a merged file above the configured file cap (default 50 MB). Depends on WP-306e only to keep the two packages off the same lines in order; it uses nothing from it but the Q-447 reading.

## Inputs
- WP-322: `TrackingStore.allocateCounterRange`, idempotent per owner and `count`.
- CR-040 section 2, "Callers" and "Owner call indexes": the flush uses the range call only, with call index 0 per key. Wrap-around limits (Q-274, Q-335) apply to the written number, not to the counter (`controlNumber` in `packages/engine/src/envelope/numbers.ts`), so a range that crosses a limit needs no special case.
- `packages/engine/src/flush/stage.ts`: `writeMerged` (X12: `next('isa', 0)`, one `next('st', st++)` per document, one `next('gs', index)` per group, `byId` built with an array copy per item; EDIFACT: `next('unb', 0)`, one `next('unh', index)` per document), `numbering(...)` (one `allocateCounter` per call, owner the output file id).
- `packages/engine/src/receive/limits.ts`: `DEFAULT_MAX_FILE_BYTES` (50 MB) and `maxFileBytesFrom(env)` (`SPUR_MAX_FILE_BYTES`), the configured file cap of NFR-06 that the receive sink already applies.
- Q-447: concurrent joins can leave a batch above `maxBytes`. The conservative reading has the flush check the written file against the 50 MB cap (NFR-06, section 4).

## Deliverables
1. **Ranges.** `writeMerged` counts the documents and groups first, then takes one range per level and key with call index 0: `st` (or `unh`) with `count` = number of documents, `gs` with `count` = number of groups, and `isa` (or `unb`) with `count` 1 through the same range call. Each document and group takes its number from its offset in the range, passed through `controlNumber` and the profile's `controlNumberLimits` as today.
2. **Idempotency.** A re-run of a flush gets the same first values, because the owner is the batch's output file id and the call index is 0 per key, so it writes the same bytes (REQ-ENG-005, Q-272). A re-run that would ask for another `count` for the same owner fails with `CONFLICT`. That cannot happen for a closed batch, whose member list is final, and the test proves it.
3. **File cap.** When the serialized interchange is larger than the configured file cap (`SPUR_MAX_FILE_BYTES`, default 50 MB, NFR-06), passed to the flush stage the way the receive sink gets it, the flush does not store or send it. The file artifact ends in `error` with `FILE_TOO_LARGE`, the batch stays `flushing` as for `SERIALIZE_INVALID` (Q-282 point 5), and the documents stay `ok`. An operator sees the error in the Errors queue.
4. **Plain fix.** The array copy per document when grouping by functional id is replaced by an append (R-04, quadratic copies).

## Acceptance criteria
- [ ] AC1 Flushing an X12 batch of 5,000 documents in one group makes exactly three counter calls (`isa`, `gs`, `st` ranges) and no `allocateCounter` call, proved with a call meter on the store. The ST02 values are consecutive from the range's first value (CR-040 section 5).
- [ ] AC2 Flushing an EDIFACT batch of 5,000 messages makes exactly two counter calls (`unb`, `unh`), and the UNH 0062 values are consecutive (CR-040 section 5).
- [ ] AC3 A batch with documents of two functional ids gets one `gs` range of 2 and one `st` range covering all documents. The groups and their numbers come out in the same order as before the change (REQ-ENV-003, Q-274).
- [ ] AC4 A range that crosses the profile's control number limit writes wrapped numbers exactly as the single allocations did, golden files unchanged (Q-274, Q-335).
- [ ] AC5 A flush re-run after a crash between the counter calls and the file write gets the same first values and writes the same bytes (REQ-ENG-005, Q-272).
- [ ] AC6 A batch whose merged file would be larger than 50 MB (test with a lowered cap) ends with the file artifact in `error` with `FILE_TOO_LARGE`, nothing stored or sent, and the batch `flushing` (NFR-06, Q-447).
- [ ] AC7 The write budget test shows 2 counter writes per level for a merged file instead of 2 per document (REQ-TRK-002, CR-040 "Write cost").
- [ ] AC8 Every existing flush, merge, acknowledgement-matching and golden test passes unchanged (WP-306 minimum: `none`, `per-run`, `window` correct under concurrency).

## Test plan
- Engine flush tests with the memory adapter set and the store's call meter; the existing goldens for AC4 and AC8; the budget test for AC7.
- Test names carry the ids, for example `CR-040 REQ-CNT-001 a 5,000-document flush makes three counter calls`.

## Out of scope
- Streaming the flush (CR-040 option D).
- The cap at the join (WP-306e).
- Changing `allocateCounter` or the mapping counter path (REQ-SCR-006, REQ-SCR-007).

## Size
About 400 to 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
