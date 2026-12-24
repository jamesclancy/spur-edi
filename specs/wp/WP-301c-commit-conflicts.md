# WP-301c: Commit conflicts: compare stored objects, re-send counter losers for free (Q-272, Q-273)
Phase: P3 · Packages: packages/engine (src/commit.ts, src/handler.ts, src/types.ts, README.md, tests), packages/domain (src/errors.ts and its test, per Q-304), specs/sections/08-processing-pipeline.md · Depends on: WP-301, WP-305, WP-307
Requirements: REQ-ENG-002, REQ-ENG-003, REQ-ENG-005, REQ-ENG-007, REQ-ENG-008, REQ-BLOB-001, REQ-SCR-006, REQ-SCR-007, NFR-09; section 8 status table, "Idempotency and leases", "Error codes"; Q-257, Q-261, Q-272 and Q-273 (decided 2026-12-24); Q-303 and Q-304 (this plan)

## Goal
Two Gate G3 decisions change how the commit handles a `CONFLICT`.
- **Q-272, option 1.** Today `putOnce` (`packages/engine/src/commit.ts`, SPEC-Q-272) keeps an object an earlier run of the job stored and never compares it (Q-257). A re-run of a mapping that reads its own state can lay a chunk object out differently, so children point at wrong offsets, and the file ends `ok` with unreadable trees and outputs. After this package, `putOnce` reads the stored object on `CONFLICT` and fails with a non-retryable error when the bytes differ, so the damage is a visible `error` on the artifact. Closing the state gap itself (Q-272 option 3) needs a change request on frozen contracts and is not part of this package.
- **Q-273, option 1.** Chunk jobs of one file that share a counter collide in the side-effect commit, and today each lost commit uses up one of the 4 attempts, so a sound file can end `error`. After this package, a job whose side-effect commit lost a counter `CONFLICT` is sent again after a short spread delay without using up an attempt, up to a higher limit.

## Inputs
- `packages/engine/src/commit.ts`: `commitStage` (side effects first, then `putOnce` per payload, children, child results, merges, next jobs, flip), `putOnce` (owner check, swallows an own-key `CONFLICT`), `requeueStage`.
- `packages/engine/src/handler.ts`: `handleMessage`, `failStage` (retry when `error.retryable && receiveCount < ATTEMPT_LIMIT`), `ATTEMPT_LIMIT = 4`.
- `packages/engine/src/receive/objects.ts` `putSame` (the receive stage's compare: SHA-256 of the stored bytes) as the pattern to reuse; `read-all.ts`.
- `packages/engine/src/deliver/stage.ts`: the AS2 copy also goes through `putOnce`.
- `packages/engine/src/types.ts` `PayloadWrite` (`body` typed as the `BlobStore.put` body; every engine caller passes a `Uint8Array` today).
- `TrackingStore.commitSideEffects` (frozen): one `CONFLICT` for the whole transaction (`details { artifactId, cancellationReasons }`).
- `@spur/domain` `jobMessageSchema` (`attempt`, REQ-ENG-002); `MAX_JOB_DELAY_SECONDS` in `envelope/merge.ts`.
- The engine README "Known re-run gaps (Q-257)" and the test that records the Q-272 gap in `packages/engine/test/translate/translate.test.ts` ("change this test when Q-272 is decided").
- Q-303 and Q-304 and their decisions once given; until then their conservative readings below.

## Deliverables
A. **Compare on `CONFLICT` (Q-272).**
1. `putOnce`, on an own-key `CONFLICT`, reads the stored object (`blobs.get`, which verifies its hash) and compares its SHA-256 with that of the new body. Equal: kept, as today. Different: throws the Q-304 error with details `{ key, artifactId }` and a message that says a re-run produced other bytes than the stored object; never bytes or tree content in the message, details or logs. A `CONFLICT` on a key that is not the job's own is rethrown unchanged, as today.
2. `PayloadWrite.body` is narrowed to `Uint8Array` (engine-internal type), so the bytes can be hashed after a failed put; any caller that passed a stream buffers it first.
3. Per Q-304 (conservative reading): the catalogue gains `PAYLOAD_MISMATCH`, severity `error`, `retryable: false`, with the help text Q-304 gives, and section 8 "Error codes" lists it with one line of meaning. If Q-304 is decided otherwise before the build, its decision replaces this deliverable.
4. The failure reaches `failStage`, which, as the code is not retryable, commits the stage as `error` with that code on the first receive. The side effects the run already committed stay (Q-272: "the first run's state writes stay applied").
5. The `// SPEC-Q-272` marker and doc comment on `putOnce` say what it does now. The README's "Damaged references" and "Configuration" gaps say the damage now ends in `error` `PAYLOAD_MISMATCH` and that the state gap itself (option 3) stays open. REQ-ENG-005 in section 8 gains one sentence: "A re-run that finds an object of its own already stored keeps it when the bytes are equal and fails with a non-retryable error when they differ (Q-272)."

B. **Free re-send after a counter `CONFLICT` (Q-273).**
6. `commitStage` marks a `CONFLICT` thrown by `commitSideEffects` for an outcome whose side effects hold at least one counter call (Q-303 point 1) so the handler can tell it from every other `CONFLICT`, without changing the error's code or the port.
7. `failStage`, for such a conflict while `job.attempt` is below `COUNTER_CONFLICT_RESENDS` (20, Q-303 point 3), re-sends the job with `requeueStage` (same queue, stage and chunk, `attempt + 1`, `delaySeconds` from deliverable 8), logs `stage.counter_conflict_resent` with `{ attempt, delaySeconds }`, emits no `Errors` metric, and acknowledges the message. From the limit on, the conflict is handled as today (retryable, uses up receives). A lease that moved meanwhile is handled as `failStage` handles it today (`stage.lease_lost`).
8. The delay is a whole number of seconds from 1 to 10, from a hash of the artifact id and the new attempt number (Q-303 point 2), so chunk jobs of one file spread and tests are repeatable.
9. Section 8: the status-table row "Stage failed after its retries" keeps its words; REQ-ENG-005 gains one sentence: "A job whose side-effect commit failed because a counter moved is sent again after a short spread delay and does not use up an attempt, up to 20 times (Q-273, Q-303)."

## Acceptance criteria
- [ ] AC1 A translate re-run whose chunk object bytes equal the stored object keeps it and ends `ok`, as before (Q-257, REQ-ENG-005).
- [ ] AC2 The recorded Q-272 case (a mapping that reads and writes its own state, crash after the chunk object is stored) now ends with the artifact `error` `PAYLOAD_MISMATCH` on the re-run's first receive, no child created by the re-run points into the stored object, and the first run's state writes stay; the test that recorded the gap is changed to assert this (Q-272, REQ-ENG-007).
- [ ] AC3 Same for a crash after the input documents and before their outputs: the file ends `error`, not `ok` with unreadable outputs (Q-272).
- [ ] AC4 A `CONFLICT` on a key that is not the job's own is still rethrown unchanged; the receive stage's `storeInbound` is unchanged; the AS2 copy of a resend with equal bytes still succeeds (REQ-BLOB-001, Q-134).
- [ ] AC5 Neither the error's message, details nor any log line holds payload bytes (section 16 logging rules).
- [ ] AC6 Two chunk jobs of one file whose mapping uses one counter, run so that one loses the counter commit on each of its first 6 tries (fault-injecting tracking store), both end `ok`, every counter value is allocated once with no gap, and the loser's artifact was never `error` (Q-273, REQ-SCR-007, REQ-ENG-008).
- [ ] AC7 Each free re-send goes to the same queue with the same stage and chunk, `attempt + 1`, and a delay of 1 to 10 seconds that is the same for the same artifact and attempt and differs across the chunk artifacts of the test; the artifact is `queued` between re-sends (REQ-ENG-002, REQ-ENG-003).
- [ ] AC8 After 20 free re-sends, a further counter conflict uses up receives as today and the artifact ends `error` `CONFLICT` once `ATTEMPT_LIMIT` is reached (Q-303).
- [ ] AC9 A `CONFLICT` of a side-effect commit with state writes and no counter call, and a `CONFLICT` from any later commit step, still use up an attempt (Q-303 point 1).
- [ ] AC10 Crash injection between the re-send and the flip back to `queued` leaves at most one live job that wins the lease; the duplicate is dropped (REQ-ENG-003, NFR-09).
- [ ] AC11 Section 8 and the catalogue carry the text of deliverables 3, 5 and 9; the catalogue test lists the new code; no `SPEC-Q-272` marker is left without the decided wording.

## Test plan
- Engine unit tests with the memory adapter set and a fake clock: `putOnce` compare (AC1, AC4, AC5), the translate crash tests that record Q-272 changed to AC2 and AC3, handler tests for the re-send rule (AC7 to AC10) with a tracking store that fails `commitSideEffects` with `CONFLICT` on chosen calls, and a two-chunk translate test (AC6).
- Domain catalogue test for the new code (AC11).
- Test names carry the ids, for example `REQ-ENG-005 Q-272 AC2 a re-run with other chunk bytes ends in PAYLOAD_MISMATCH`.

## Out of scope
- Q-272 option 3 (records of the state a run read or wrote): needs a change request on `packages/ports/src` and `packages/tracking/src/keys.ts`, raised separately.
- Running chunk jobs one after another (Q-273 option 2) or allocating counters outside the transaction (option 3).
- Any change to `TrackingStore`, `BlobStore` or the job message shape.
- Retry rules of other errors, the deliver backoff schedule.

## Size
About 600 to 900 changed lines with tests: about 300 for part A, about 450 for part B.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
