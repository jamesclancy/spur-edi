# WP-325: Merge batch crash tests, the window join's generation, frozen memory snapshots, README tidy
Phase: P3 · Packages: packages/engine (`src/envelope/merge.ts`, flush and merge tests, `README.md`), packages/adapters-local (`src/config-memory.ts` and its test), packages/config-compiler and packages/domain (the deep-freeze helper only), packages/ports (`contract/config.ts` only; not the frozen `src/`) · Depends on: WP-306c, WP-306e, WP-323
Requirements: REQ-ENG-003, REQ-ENG-005, REQ-ENG-040..047, REQ-ARC-003, REQ-ARC-006; section 8 stage 4 (merge batches, `flush` job), section 16 "Operations" (lost job sends); CR-036, CR-040; Q-274 (decided 2026-12-24); follow-ups of PRs #284, #289 and #253

## Goal
The merge batch cap of WP-306e is proven to survive a crash at its riskiest point, and two small untidy spots in the join are fixed. The in-memory config snapshot fake shares one deep-frozen object, as production has since WP-323, so a caller that writes into a snapshot fails in every test, not only in tests that use the blob adapter. The contract suite catches an adapter that copies only part of a snapshot. The engine README stops calling Q-274 open.

## Inputs
- `packages/engine/src/envelope/merge.ts`: `join`, `generationOf`, `GENERATION_LOOKAHEAD`, `closeMergeBatch` then the flush `queue.send`; `openMergeBatch` returns any open batch of the key.
- The lost-flush net: `flushDue` (a `flushing` batch whose file is older than the age limit), the run completion hook (`per-run`) and the window's delayed job (WP-306c).
- WP-306e review (PR #284): no test proves a flush after a crash between `closeMergeBatch` and `queue.send`; a `window` join handed an open batch from an earlier slot proposes `generation + 1` of the current slot and skips generation 0; `join` has no guard for a write larger than `maxBytes` on an empty batch.
- `packages/adapters-local/src/config-memory.ts`: `current` and `publish` use `structuredClone`.
- `packages/config-compiler/src/snapshots.ts` (WP-323): the deep-freeze helper.
- `packages/ports/contract/config.ts`: the "a write into a returned snapshot" case checks only a top-level array.
- `packages/engine/README.md`: the "Profile" bullet says "(Q-274, open)".

## Deliverables
1. **Crash tests.** Tests that stop the join after `closeMergeBatch` and before the flush `queue.send`, for a batch closed by the cap and for a `per-run` and a `window` batch, then run the repair path each relies on, and check the batch is flushed once.
2. **Generation.** A `window` join handed an open batch of an earlier slot starts the current slot at generation 0 instead of skipping it.
3. **Guard.** A merge write larger than the leg's `maxBytes` reaching `join` on an empty batch fails with `INTERNAL` instead of opening generation after generation.
4. **Memory snapshots.** `MemoryConfigSnapshots` deep-freezes each published config once and returns that object from `current`, using the same deep-freeze helper as the production adapter. `packages/config-compiler` depends on `packages/adapters-local`, so the helper moves to `packages/domain` and both import it; it is not duplicated.
5. **Contract.** The shared `ConfigSnapshots` suite's write case also writes into a nested object and a nested array (for example a code list's entries), and requires that the stored snapshot is unchanged: either the write throws (shared and frozen) or a fresh read still has the old value (a full copy). A shallow or partial copy fails.
6. **README.** The engine README profile bullet cites Q-274 as decided, with the conservative readings that stand.

## Acceptance criteria
- [ ] AC1 A batch closed by `maxDocuments`, with the job stopped between `closeMergeBatch` and the flush send, is flushed exactly once by the lost-flush sweep, and its file holds every member (REQ-ENG-003, CR-036, CR-040).
- [ ] AC2 The same crash for a `per-run` batch is repaired by the run completion hook, and for a `window` batch by its delayed job; each flushes once (REQ-ENG-040..047).
- [ ] AC3 A `window` join handed a full open batch of the previous slot opens `batchIdOf(key, currentSlot, 0)`; written first, it fails on main (REQ-ENG-005).
- [ ] AC4 A merge write larger than `maxBytes` given to `join` with an empty batch throws `INTERNAL` and writes no batch (REQ-CON-004).
- [ ] AC5 Two `current` calls on `MemoryConfigSnapshots` return the same object, and writing into a nested field throws `TypeError` (REQ-ARC-006, WP-323 AC1 and AC2 applied to the fake).
- [ ] AC6 The contract suite fails against a test adapter that returns a shallow copy, and passes against the memory and blob adapters (REQ-ARC-003).
- [ ] AC7 The engine, channels, api and holdout-runner suites pass with the frozen memory fake.
- [ ] AC8 `grep "Q-274, open" packages/engine/README.md` finds nothing.

## Test plan
- Unit tests in `packages/engine/test/envelope/` and `test/flush/` with an injected failure between the two calls (AC1 to AC4).
- `packages/adapters-local` unit tests and the shared contract suite (AC5, AC6).
- Test names carry the ids, for example `CR-040 REQ-ENG-003 a capped batch closed before its flush send is flushed once`.

## Out of scope
- Range allocation, the flush file cap and the flush's array copy (WP-306f). Coordinate test files with WP-306f if both are open at once.
- A deep read-only `CompiledConfig` type.

## Size
About 500 to 800 changed lines, mostly tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
