# WP-306d: Envelope settings: wrap-around limits and GS01 for other transaction sets (Q-274 points 2 and 3)
Phase: P3 · Packages: packages/domain (src/config/envelope.ts and its test), packages/engine (src/envelope/numbers.ts, src/envelope/write.ts, src/envelope/step.ts, src/flush/stage.ts, README.md, tests), specs/sections/12-partners-envelopes-acknowledgements-code-lists-c.md · Depends on: WP-306, WP-306b, WP-301c
Requirements: REQ-ENV-001, REQ-ENV-003, REQ-ENV-005, REQ-CNT-001, REQ-ENG-005; REQ-SCR-006 (state writes); Q-274 points 2 and 3, Q-257 gap 3, Q-303 (all decided); Q-335 (decided)

## Goal
REQ-ENV-003 says wrap-around limits are configurable, and REQ-ENV-001 derives GS01 only for 850, 810, 856 and 997, but the envelope settings have a field for neither. Today every control number wraps after the highest number its element holds (`// SPEC-Q-274` point 2 in `packages/engine/src/envelope/numbers.ts`), and any other X12 transaction set is `CONFIG_INVALID` (point 3 in `packages/engine/src/envelope/write.ts`). The spec owner decided on 2026-12-24 to add optional fields for both to the envelope settings in `packages/domain`, so other X12 transaction sets can be sent. When this package is done, a profile can set a lower wrap-around limit per control-number level and a GS01 per additional transaction set, and the envelope step and the merge flush use them. Without the new fields everything behaves as today.

The package also adds the engine README warning the spec owner asked for about free counter re-sends and state writes (deliverable 6).

## Inputs
- `packages/domain/src/config/envelope.ts`: `x12Fields`, `edifactFields`, the strict complete schemas, `envelopeProfileSettingsSchema` (each field optional per layer), `resolveEnvelopeSettings` (nested objects are replaced as a whole), the REQ-DB-006 secret-key check that runs first.
- Consumers that pick the fields up from the schema without changes: `packages/config-compiler/src/schema.ts`, `packages/graphql/src/schema/partners.ts` (`settings: JSON`, so `apps/api/schema.graphql` does not change), `packages/edi-core` `writeX12Interchange` (validates with `x12EnvelopeSettingsSchema`), and the console form generated from the schema (`apps/web/scripts/emit-form-schemas.ts`, git-ignored output; `SchemaForm` renders objects and records).
- `packages/engine/src/envelope/numbers.ts`: `LEVELS` (limit and width per level), `controlNumber(level, value)`, `allocateNumbers`, `TRIAL_NUMBERS`.
- `packages/engine/src/flush/stage.ts`: `numbering(...)` calls `controlNumber(level, value)`; groups by `functionalId(...)`.
- `packages/engine/src/envelope/write.ts`: `FUNCTIONAL_IDS` and `functionalId(tree, grammar)`.
- `packages/engine/README.md`: "Envelope" (the `CONFIG_INVALID` row names "an unknown GS01"), "Retries" (the free re-send row, `COUNTER_CONFLICT_RESENDS` 20, `ATTEMPT_LIMIT` 4), "Known re-run gaps (Q-257)".
- `packages/engine/src/commit.ts`: `commitStage` commits each document's side effects in turn (`for (const { artifactId, effects } of outcome.sideEffects)`), so a later document's counter `CONFLICT` comes after earlier documents of the same job committed.
- Q-274 with its decision; Q-335 (conservative reading below).

## Deliverables
1. **Wrap-around limits (Q-274 point 2).** The X12 settings gain an optional `controlNumberLimits` strict object with optional `isa`, `gs`, `st`; the EDIFACT settings gain one with optional `unb`, `unh`. Each is an integer from 1 to the highest number the element holds (999999999 for ISA13, GS06, ST02; 99999999999999 for UNB 0020 and UNH 0062). A value out of range is `CONFIG_INVALID` through the schema.
2. **GS01 (Q-274 point 3, SPEC-Q-335).** The X12 settings gain an optional `functionalIds` record: key a transaction set id (`^[0-9]{3}$`), value a GS01 (`^[A-Z]{2}$`). Keys 850, 810, 856, 997 and 999 are refused with `CONFIG_INVALID`, so the derived ids of REQ-ENV-001 cannot be changed (Q-335 point 2).
3. **Engine use.** `controlNumber` takes the level's limit from the resolved settings when set, and the element maximum otherwise; the written number stays `((value - 1) mod limit) + 1` with today's padding width, and the counter is never reset (Q-335 point 3). The envelope step and the flush (`numbering`) pass the resolved settings' limits. `functionalId` takes the settings: the built-in map first, then `functionalIds`; a set in neither is still `CONFIG_INVALID` with the existing message and details. The merge flush groups by this id. Trial writes still use 1 for every level.
4. **Markers.** The `// SPEC-Q-274` markers for points 2 and 3 are replaced by doc comments that say what the code does now, with `// SPEC-Q-335` where the Q-335 reading applies. Markers for points 1 and 4 to 7 stay.
5. **Spec text.** Section 12: REQ-ENV-001 gains "Other transaction sets take GS01 from the profile's `functionalIds` (Q-274)." REQ-ENV-003 gains "Each level's limit is set in the profile's `controlNumberLimits`; unset means the highest number the element holds (Q-274)."
6. **README.** The "Envelope" section describes both fields, the layer rule (both are nested objects, replaced as a whole by a higher layer, like `separators`, Q-335 point 4), and that changing a limit changes the next number written without resetting the counter. The "Known re-run gaps (Q-257)" "State writes" bullet gains this warning: in a job with several documents, side effects are committed one document at a time, so a counter `CONFLICT` on a later document re-sends the whole job (Q-273, Q-303, WP-301c) and each re-run applies the state writes of the documents that already committed again. With 20 free re-sends and 4 receives, that is up to 24 times instead of 4. A mapping that counts or accumulates in state over such a job over-counts.

## Acceptance criteria
- [ ] AC1 Domain: a profile with `controlNumberLimits` `{ isa: 99999, st: 9999 }` (X12) and `{ unh: 999999 }` (EDIFACT) parses as a layer and as complete settings; 0, a negative, a fraction, or a value above the element maximum is refused; an unknown key inside `controlNumberLimits`, or an EDIFACT level in an X12 profile, is refused (REQ-ENV-003, Q-274 point 2).
- [ ] AC2 Domain: `functionalIds` `{ "855": "PR", "860": "PC" }` parses; a key that is not three digits, a value that is not two upper-case letters, and any of the keys 850, 810, 856, 997, 999 are refused; an EDIFACT profile with `functionalIds` is refused (REQ-ENV-001, Q-274 point 3, Q-335).
- [ ] AC3 Domain: `resolveEnvelopeSettings` with `controlNumberLimits` in the editype default and a different `controlNumberLimits` in the partner override returns the override's object whole (REQ-ENV-005, Q-335 point 4).
- [ ] AC4 Engine: with an ST02 limit of 9999 and the partner's `ctl:x12:st:<partnerId>` counter last allocated at 9998, the next envelope writes ST02 and SE02 `9999`, the one after writes `0001`, and the counter value is then 10000; ISA13 still has nine digits (REQ-ENV-003, REQ-CNT-001).
- [ ] AC5 Engine: the same limit applies in a merged (`per-run`) X12 file written by the flush, and to UNH 0062 in a merged EDIFACT file (REQ-ENV-003, WP-306b).
- [ ] AC6 Engine: an 855 document whose profile maps 855 to `PR` is written with GS01 `PR` and parses back with the X12 codec; without the entry it ends `error` `CONFIG_INVALID` as today; an 850 still gets `PO` (REQ-ENV-001, Q-274 point 3).
- [ ] AC7 Engine: a merged X12 file with 855 and 850 documents has two groups, `PR` and `PO`, in order of first use (REQ-ENV-001, WP-306b).
- [ ] AC8 Without either field, the existing envelope and flush tests pass unchanged, and a re-run after a crash still writes the same bytes and reuses the same numbers (REQ-ENV-003, REQ-ENG-004).
- [ ] AC9 Section 12 and the engine README carry the text of deliverables 5 and 6; no `SPEC-Q-274` marker for points 2 or 3 is left (Q-257 gap 3, Q-303).

## Test plan
- `packages/domain/test/envelope.test.ts` for AC1 to AC3.
- `packages/engine/test/envelope/` (memory adapter set, profile fixtures in `support.ts`) for AC4, AC6, AC8; the flush tests for AC5 and AC7. Counter values are set up by allocating through `TrackingStore.allocateCounter` on the memory store.
- Test names carry the ids, for example `REQ-ENV-003 Q-274 AC4 ST02 wraps at the profile's limit`.

## Out of scope
- Q-274 points 1 and 4 to 8: decided as built (points 1 to 7) or by CR-034 (point 8); no change.
- Closing the state-write gap itself (Q-272 option 3): needs a change request on `packages/ports/src` and `packages/tracking/src/keys.ts`, raised later. Deliverable 6 only documents it.
- Changing the free re-send limit or which conflicts qualify (Q-303, decided).
- Envelope override hooks (REQ-SCR-012, CR-030). Console screens beyond what the generated form gives.
- Any change to `apps/api/schema.graphql` or `packages/db/schema` (settings stay JSON).

## Size
About 500 to 800 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
