# WP-315: Exact run counts in the tracking store (CR-031)
Phase: P3 · Packages: packages/ports (`src/tracking.ts`, contract suite and type tests, exactly as CR-031 approves), packages/tracking (`store.ts`, codecs, `ItemTable`), packages/adapters-aws (`DynamoItemTable`), packages/adapters-local (`MemoryItemTable`), packages/engine (only `runId` on `error -> queued` retries in its tests) · Depends on: WP-010, WP-301
Requirements: REQ-TRK-002, REQ-TRK-003, REQ-ENG-003, REQ-ENG-004, REQ-ENG-005, REQ-CON-007; section 7 artifact, run and run counter shard items; CR-031, Q-257

## Goal
Run counts are exact. The tracking store applies each count in the same conditional transaction as the write it describes, so a crash, a re-run, a duplicate delivery or an SDK retry can neither lose a count nor add it twice. A snapshot read of all 16 shards never shows a false zero. WP-309 builds run completion on this.

## Inputs
- **CR-031 (approved 2026-12-23) is the specification**: "What is counted", "Proposed signatures", "Keys and items", "How the store does it", "Adapters", "Tests" and "Compatibility". It is the approval to edit the frozen `packages/ports/src/tracking.ts`, for the members it shows and no others. `packages/tracking/src/keys.ts` does not change.
- `packages/tracking/src/store.ts`, `write-meter.ts`; `packages/ports/contract/tracking.ts`.
- The public AWS DynamoDB documentation, to confirm what the CR states from general knowledge: transaction size and item limits, write unit cost, cancellation reasons, conflict errors for plain writes, client request tokens and the isolation of `TransactGetItems`. If one differs in a way that changes the design, stop and raise a question.

## Deliverables
- The port changes: `NewArtifact.counted`, `StatusChange.runId`, `ChildGroup`, `Run.open`, `writeChildGroups`, `sealRun`, `getRunCounts` with `snapshot`, and the narrowed `addRunCounts`.
- The store changes: counted transactions for `createArtifact`, `writeChildren`, `writeChildGroups`, `completeStage` and `transitionStatus`; dropping children that exist; shard choice; conflict retries with jitter; `completeRun` refusing an open run.
- `ItemTable.transactGet` in the DynamoDB and memory tables, and the mapping of `TransactionConflictException` on plain writes.
- The write-meter figures of WP-010 AC14 updated.
- Every `error -> queued` retry in the tests of `packages/engine` passes the `runId` that CR-031 now requires: today `test/deliver/deliver.test.ts` (WP-307) and `test/parse/config.test.ts` (WP-303), and any other that reaches `main` before this package merges. No other engine change.
- `DynamoItemTable.transact` gives `onChange` the new image of every item it updates, because WP-312's in-process indexer drops an update without one. The store itself finishes artifacts with a transactional put, which already carries the image, so this is a safeguard. Read the items back only when `onChange` is set, so the write budget and AWS, which uses Streams, are not affected.

## Acceptance criteria
- [ ] AC1 Each row of CR-031's "What is counted" table gives exactly that change; an illegal move or a stale version changes no count (REQ-TRK-003).
- [ ] AC2 `createArtifact`, `writeChildren` and `writeChildGroups`, repeated and run in parallel with the same children, count each child once; a call that mixes new and existing children counts only the new ones (REQ-ENG-004).
- [ ] AC3 250 children in one call, children of two runs in one call and a repeated id in one call are counted right; batches stay within the transaction's item and size limits.
- [ ] AC4 Two parallel `completeStage` calls with one version count one outcome, and the other gets `CONFLICT` (REQ-ENG-003).
- [ ] AC5 A retry without `runId`, with the current run, or `runId` on another move is `CONFIG_INVALID`; a valid retry moves the artifact, counts it in the new run and leaves the old run's counts unchanged.
- [ ] AC6 An artifact with `counted: false` never changes counts until it is retried.
- [ ] AC7 200 artifacts created and completed in parallel end at `{ pending: 0, ok: 200, error: 0 }` (REQ-TRK-003).
- [ ] AC8 `completeRun` on an open run is `CONFLICT`; `sealRun` twice is harmless; then `completeRun` succeeds once.
- [ ] AC9 While a chain of parents each creates a child and then finishes, no snapshot read shows `pending` 0 before the end.
- [ ] AC10 A transaction conflict is retried on another shard, and running out of attempts gives `INTERNAL`, never `CONFLICT`.
- [ ] AC11 The config import (`apps/api/src/sources/bundles.ts`) and `commitStage` work unchanged.
- [ ] AC12 With `onChange` set, an artifact completed or retried through the DynamoDB store reaches the in-process indexer with its new status and version, and older images never replace newer ones (WP-312).

## Test plan
- AC1 to AC9 in the contract suite, on the memory adapter and DynamoDB Local (Testcontainers). AC10 as unit tests in `packages/tracking` with a stub table. AC11 through the existing suites. AC12 on DynamoDB Local.

## Out of scope
- Run completion, `commitStage` and run ids in jobs (WP-309). Merge batches (WP-306b).
- Any change to `keys.ts` or to port members CR-031 does not show.

## Size
About 700 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
