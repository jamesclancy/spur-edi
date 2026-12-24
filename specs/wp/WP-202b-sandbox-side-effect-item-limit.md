# WP-202b: The sandbox enforces the 100-item side-effect limit (Q-271)
Phase: P2 · Packages: packages/script-runtime (src/sandbox/bridge.ts and tests, test-bench tests), packages/domain (MAPPING_LIMIT help text, a shared constant), packages/engine (src/translate/step.ts: use the shared constant, marker only), specs/sections/08-processing-pipeline.md, specs/sections/10-mapping-scripts.md · Depends on: WP-202, WP-205, WP-305, WP-526
Requirements: REQ-SCR-003, REQ-SCR-006, REQ-SCR-007, REQ-SCR-011, REQ-ENG-005; section 8 "Error codes" (`MAPPING_LIMIT`); Q-228, CR-026, Q-271 (decided 2026-12-24), Q-277 (chained documents share the input's side effects)

## Goal
The spec owner decided Q-271 on 2026-12-24 (option 1): both limits hold. A document may make up to 1,000 state writes (REQ-SCR-003), but commits its side effects in one transaction of at most 100 items (REQ-ENG-005); more is `MAPPING_LIMIT` with no side effects. Today only the translate step checks the 100 (SPEC-Q-271 in `packages/engine/src/translate/step.ts`), so a mapping passes the mapping test bench and fails in production. When this is done, the rule is written into REQ-SCR-003 and the `MAPPING_LIMIT` text of section 8, and the sandbox counts side-effect items as the script makes them and stops the run with `MAPPING_LIMIT` at the 101st, so the test bench, the mapping studio and production report the same error.

## Inputs
- Q-271 and its decision. An item is one state key written (several writes to one key are one item), one counter call, or one counter (`ChainEffects.items` in `packages/engine/src/translate/chain.ts`: `state.size + counters.length + calls.size`).
- `packages/script-runtime/src/sandbox/bridge.ts`: `countStateWrite` (the 1,000 state-write limit, `fatal` with `MAPPING_LIMIT`), `counterNext` (`counterCalls`, `counters`), the state write and delete paths and their buffer.
- `packages/engine/src/translate/step.ts`: `MAX_SIDE_EFFECT_ITEMS = 100` and the `overLimit` check over the whole chain (`details { mappingId, versionId, items, limit }`), which stays: one sandbox run sees one mapping, while a chain's documents commit together with the input document.
- `packages/script-runtime/src/test-bench/run.ts` (REQ-SCR-011): reports a case's outcome, `error` with code and message.
- `packages/domain/src/errors.ts`: the `MAPPING_LIMIT` entry (help text names three limits today).
- `ScriptLimits` in `packages/ports/src/script-runtime.ts` is frozen and is not changed: the 100 is DynamoDB's transaction limit, not a tenant setting, so it is a constant, not a field of `ScriptLimits`.

## Deliverables
1. **Spec text.** REQ-SCR-003 gains, after the list of limits: "A document's side effects commit in one transaction of at most 100 items (REQ-ENG-005): one per state key written (several writes to one key are one item), one per counter call and one per counter. The documents of a chain share the 100. Over 100 raises `MAPPING_LIMIT`, and no side effect of the document is committed (Q-271)." The breach list at the end of REQ-SCR-003 and the `MAPPING_LIMIT` parenthesis in section 8 "Error codes" name side-effect items next to output documents, chain depth and state writes.
2. **Shared constant.** `MAX_SIDE_EFFECT_ITEMS = 100` exported once from packages/domain (beside the error catalogue or a small limits module), used by the sandbox and by `translate/step.ts` instead of its local copy. Engine code still depends only on ports and domain.
3. **Sandbox count.** The bridge keeps the item count of the run: a state write or delete to a key not yet written in this run adds one, a repeat to the same key adds none; each `counters.next` call adds one, plus one the first time the run uses a counter key (the key as allocated, with its reset suffix, as `CounterCall.key` holds it). The call that would make it 101 sets `fatal` to `MAPPING_LIMIT` with the message "The mapping's counters and state writes need more than 100 items; one document can commit 100" and throws, as `countStateWrite` does. The run's outcome is `error` `MAPPING_LIMIT` and, as for every run that does not end `ok`, its buffered side effects are dropped, not committed (REQ-SCR-006). The 1,000 state-write limit is unchanged and checked first, so its own message still wins when it is reached. Hook bundles make no side effects and are unaffected.
4. **Engine.** `translate/step.ts` keeps its chain-wide check with the shared constant; its `// SPEC-Q-271` marker becomes a reference to REQ-SCR-003.
5. **Catalogue.** The `MAPPING_LIMIT` help text also names side-effect items. Severity and `retryable: false` are unchanged.

## Acceptance criteria
- [ ] AC1 A mapping that writes 100 distinct state keys runs `ok`; one that writes 101 ends `error` `MAPPING_LIMIT` with the side-effect message and its source location, and none of its side effects is committed (REQ-SCR-003, REQ-SCR-006, Q-271).
- [ ] AC2 Writing one key 500 times is one item and runs `ok`; 1,001 writes to one key still end with the state-write message (REQ-SCR-003).
- [ ] AC3 50 `counters.next` calls on one counter are 51 items and run `ok`; 50 calls on each of two counters are 102 items and end `MAPPING_LIMIT`; a mix of state keys, counter calls and counters is counted as `ChainEffects.items` counts it, shown by a table test that runs the same side effects through both counts (REQ-SCR-007, Q-271).
- [ ] AC4 The mapping test bench reports a case whose mapping makes 101 items as outcome `error` `MAPPING_LIMIT`; a case that expects that error passes, and a case that expects `ok` fails with the outcome diff (REQ-SCR-011, Q-271).
- [ ] AC5 In the translate stage, a document whose single mapping makes 101 items ends `error` `MAPPING_LIMIT` with no side effects and the file's other documents commit; a chain whose steps make 60 items each still ends `MAPPING_LIMIT` through the engine's chain-wide check (REQ-ENG-005, Q-277).
- [ ] AC6 REQ-SCR-003 and section 8 carry the rule of deliverable 1; the catalogue test passes with the new help text; no `SPEC-Q-271` marker is left in the code (Q-271).
- [ ] AC7 No change to `packages/ports/src` or `packages/mapping-sdk/index.d.ts`.

## Test plan
- Sandbox unit tests in `packages/script-runtime/test/` beside the state-write limit tests (AC1 to AC3), named like `REQ-SCR-003 Q-271 AC1 101 state keys end in MAPPING_LIMIT`.
- A test-bench test with a small mapping source (AC4).
- An engine translate test with the memory adapters and the real sandbox, or the fake runtime the translate tests use, returning a 101-item run (AC5).

## Out of scope
- Committing a document's side effects in several transactions (Q-271 option 2, rejected).
- Making the 100 a tenant setting, or any change to `ScriptLimits`.
- Mapping studio UI changes: it already shows a case's outcome.

## Size
About 250 to 450 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
