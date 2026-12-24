# WP-322: Counter ranges and merge batch sizes in the tracking store (CR-040)
Phase: P3 · Packages: packages/ports (`src/tracking.ts`, `contract/tracking.ts`), packages/tracking (`src/store.ts`, item codecs and schemas), packages/engine (`src/envelope/merge.ts`, the two `addMergeMember` calls only), specs/sections/07-data-model.md, specs/sections/08-processing-pipeline.md, specs/sections/12-partners-envelopes-acknowledgements-code-lists-c.md · Depends on: WP-010, WP-306b, WP-315
Requirements: REQ-CNT-001, REQ-TRK-002, REQ-ENG-040..047, REQ-ENV-003, NFR-06; CR-040 (approved 2026-12-24) sections 1 to 4, option B, and its Decision; review finding R-04 (part)

## Goal
The frozen `TrackingStore` port gains the CR-040 additions, exactly as the approved CR lists them: `allocateCounterRange`, `MergeBatch.bytes` and `MergeMember.size`. The tracking store implements them for the memory and DynamoDB tables, and the port contract suite proves them. The spec text of CR-040 goes in. This is the only package in the CR-040 plan that edits a frozen contract, and CR-040 authorises each edit. It goes first: WP-306e enforces the batch cap on top of it, and WP-306f moves the flush to range allocation.

## Inputs
- CR-040 section 2 (the `allocateCounterRange` declaration and its doc comment), section 3 (REQ-CNT-001), section 4 (contract tests), option B ("`MergeBatch` gains `bytes`, `MergeMember` gains `size`, and `addMergeMember` adds the size in the same write that counts the member"), and the Decision (option B, open points with the suggested answers: range of at most 100,000 values).
- `packages/ports/src/tracking.ts` (frozen): `MergeBatch`, `MergeMember`, `CounterAllocation`, `TrackingStore.addMergeMember`, `allocateCounter`.
- `packages/tracking/src/store.ts`: `openMergeBatch` (new batch with `memberCount: 0`), `addMergeMember` (one transaction: member put on non-existence, batch `ADD memberCount 1` where `status = open`), `allocateCounter` (allocation read, counter `ADD value 1`, allocation put on non-existence). `packages/tracking/src/keys.ts` is frozen and does not change: the allocation item keeps its key.
- `packages/ports/contract/tracking.ts`: the shared suite run against the memory table and DynamoDB Local.
- `packages/engine/src/envelope/merge.ts`: the document join (`join`) and the run index member in `ensureFile` both call `addMergeMember`.

## Deliverables
1. **Port (frozen, CR-040 only).** In `packages/ports/src/tracking.ts`:
   - `TrackingStore.allocateCounterRange(tenantId, key, owner, count): Promise<bigint>` with the CR's doc comment word for word, placed after `allocateCounter`.
   - `MergeBatch.bytes: number`, documented as the sum of the members' `size`.
   - `MergeMember.size: number`, documented as the serialized document's size in bytes.
   No other change to the file. `allocateCounter` and its contract tests do not change.
2. **Store.**
   - `allocateCounterRange`: the same three steps as `allocateCounter`, with `ADD value :count`. The allocation item stores the first value and `count`. The first value is the updated value minus `count`, plus 1. A repeat with the same owner returns the stored first value and takes nothing. A repeat with the same owner and another `count` is `CONFLICT`. `count` must be an integer from 1 to 100,000, otherwise `CONFIG_INVALID`. REQ-CNT-001 still holds: one atomic `UpdateItem` with `ADD`.
   - `openMergeBatch` creates a batch with `bytes: 0`. `addMergeMember` stores `size` on the member and adds it to `bytes` in the same transaction item that adds 1 to `memberCount`, so the write count per member does not change (REQ-TRK-002). A repeated member adds nothing, as today.
   - Codecs: the merge batch decodes `bytes`, and the merge member decodes `size`. An item written before this change, without the attribute, decodes as 0 (nothing is deployed, but test fixtures and DynamoDB Local tables may hold such items). `listCounterAllocations` returns a range allocation as one entry whose `value` is the first value.
3. **Callers.** The document join passes the serialized document's byte length as `size`. The run index member written by `ensureFile`, which names a batch file, not a document, passes `size: 0`. Nothing else in the engine changes here.
4. **Contract tests** (CR-040 section 4) in `packages/ports/contract/tracking.ts`, run against both tables, plus `bytes` and `size` cases.
5. **Spec text** (CR-040 sections 1 and 3, word for word):
   - Section 8 stage 4 gains the merge batch cap paragraph, with the defaults (5,000 documents, 40 MB), the optional lower leg values in `merge_policy`, the next generation, and the early flush of a batch closed by the cap.
   - Section 12 REQ-CNT-001 gains the range sentence.
   - Section 7: the merge batch item lists `bytes`, the merge member item lists `size`, and the counter allocation item lists `count` for a range.

## Acceptance criteria
- [ ] AC1 `packages/ports/src/tracking.ts` differs from main only by `allocateCounterRange` with the CR-040 doc comment, `MergeBatch.bytes` and `MergeMember.size`. The reviewer checks the diff against CR-040 section 2 and option B (frozen contract rule).
- [ ] AC2 A range of `n` returns the first value, and the next single allocation on the key returns first plus `n` (CR-040 section 4, REQ-CNT-001).
- [ ] AC3 A repeat with the same owner returns the same first value and does not move the counter. The same owner with another `count` is `CONFLICT` (CR-040 section 4).
- [ ] AC4 Twenty concurrent ranges of random sizes on one key never overlap, and their union is contiguous from the old value plus 1 (CR-040 section 4).
- [ ] AC5 `count` of 0, of 1.5, of 100,001 and negative is `CONFIG_INVALID`, and the counter does not move (CR-040 section 4, open point 5).
- [ ] AC6 Adding members of sizes 10, 20 and 30 gives `memberCount` 3 and `bytes` 60. Adding the same member again leaves both unchanged. Adding to a `flushing` batch is still `CONFLICT` and changes neither (option B).
- [ ] AC7 The write meter shows the same number of writes per `addMergeMember` as before, and two writes per range allocation whatever its `count` (REQ-TRK-002, CR-040 "Write cost").
- [ ] AC8 AC2 to AC7 pass against the memory table and DynamoDB Local (WP-010 minimum: adapters pass the TrackingStore suite against DynamoDB Local).
- [ ] AC9 Every existing engine, tracking and port test passes unchanged apart from the added `size` and `bytes` fields in fixtures. The engine's merge and flush behaviour does not change in this package.
- [ ] AC10 Sections 7, 8 and 12 show the CR-040 text.

## Test plan
- The port contract suite for AC2 to AC8; tracking unit tests for codecs and old items without the attributes.
- The existing engine merge and flush tests for AC9.
- Test names carry the ids, for example `CR-040 REQ-CNT-001 concurrent ranges never overlap`.

## Out of scope
- Enforcing the cap at the join and the early flush (WP-306e).
- Using ranges in the flush, and the call-count test (WP-306f).
- Any change to `packages/tracking/src/keys.ts`, `packages/db/schema` or `apps/api/schema.graphql`.

## Size
About 600 to 900 changed lines, most of them contract tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
