# WP-308d: X12 acknowledgements: ST03 on a 999, and checked TA1 values
Phase: P3 · Packages: packages/engine (`src/acks/x12.ts`, `src/acks/generate.ts`, `src/envelope/write.ts`), packages/test-fixtures (new golden cases) · Depends on: WP-308, WP-306d
Requirements: REQ-ACK-001, REQ-ACK-002, REQ-ENV-001, REQ-GRM-008; Q-276, Q-445, Q-446; review findings R-10 and R-13

## Goal
Two small fixes in the X12 acknowledgement writer. A generated 999 names its implementation convention in ST03 when the tenant's 999 grammar declares that element. A TA1 never carries a value from the partner's ISA that could break it: each copied value is checked against its ISA format and our outbound separators before it is written.

## Inputs
- **Grammar check (R-10).** The repository holds no X12 transaction set grammar: X12 grammars are tenant imports (ADR-012, Q-007, WP-114), and the 997 and 999 records come from the tenant's grammar by place (Q-276 point 2). `packages/grammar` names ST03 only in the description of `syntax.x12Version` ("GS08 / ST03 family"); `x12Version` is `00401` or `00501`, not a full convention reference. So whether ST03 exists is known only from the tenant's 999 grammar at run time, and the value to write is not stated by the spec: Q-445 records the reading.
- `packages/engine/src/acks/x12.ts`: `node('ST', type, '0001')` for both 997 and 999; `interchangeAckTree` copies ISA13, ISA09 and ISA10 into TA101 to TA103.
- `packages/engine/src/envelope/write.ts`: `writeTa1` joins the TA1 values with our outbound element separator and appends our segment terminator. Its comment says no separator can be in them, which holds only in part: `readIsa` refuses the inbound element separator and non-ASCII bytes in a field, but not the inbound segment terminator, and our outbound separators may differ from the partner's.
- `packages/domain/src/config/envelope.ts`: `gsVersion` (GS08 of the groups we write).
- Q-446 records the reading for a TA1 whose copied values fail their format.

## Deliverables
1. **ST03 (R-10, Q-445).** When the acknowledgement type is 999 and the tenant's 999 grammar declares a third element in its ST record, the writer fills it with the `gsVersion` of the envelope settings that write the 999's group, so ST03 equals that group's GS08. A 997, or a 999 grammar whose ST record has two elements, is written exactly as today.
2. **TA1 values (R-13, Q-446).** Before writing, each value copied from the inbound ISA is checked: ISA13 is 9 digits, ISA09 is 6 digits, ISA10 is 4 digits. Each TA1 value must also hold none of our outbound element, component, repetition or segment separators. A value that fails is not written: no TA1 is produced for that interchange, and the inbound file gets a warning event that names the TA1 and the field (`TA101`, `TA102` or `TA103`), never the value. The 997 or 999 for the same file is not affected.
3. **Writer comment.** The comment in `writeTa1` states the check that now makes it true.

## Acceptance criteria
- [ ] AC1 With a tenant 999 grammar whose ST record declares ST01 to ST03 and a profile with `gsVersion: 005010X231A1`, the generated 999 has `ST*999*0001*005010X231A1`, and its group's GS08 is the same value. A new golden case in `packages/test-fixtures` shows the whole 999 (R-10, Q-445).
- [ ] AC2 With a 999 grammar whose ST record has two elements, the 999 is byte for byte as before. Every 997 golden is unchanged (WP-308 minimum: 997, 999 and CONTRL generated and matched via GSI1).
- [ ] AC3 Written first, failing on main: an inbound ISA whose ISA13 holds our outbound segment terminator (a partner using other separators than ours) produces no TA1 and a warning event naming `TA101`. Before the fix the TA1 is broken (R-13, Q-446).
- [ ] AC4 An ISA09 of `2412AB` or an ISA10 of `12:3` produces no TA1 and a warning event naming the field. A valid ISA still produces the same TA1 as before, golden unchanged (R-13).
- [ ] AC5 No warning event or log line contains the copied value (REQ-CON-008).
- [ ] AC6 Acknowledgement matching (WP-308b) of a 999 with ST03 against our outbound file still works: the matching test passes with the AC1 file.

## Test plan
- Engine acknowledgement tests with invented grammars (as `packages/engine/test/acks/support.ts` builds them) and new golden cases; `pnpm golden:update` only for the new cases, explained in the PR.
- Test names carry the ids, for example `R-13 REQ-ACK-001 a TA1 value holding our segment terminator is not written`.

## Out of scope
- Writing the TA1 through the generic X12 writer instead of the string join. The check makes the join safe and keeps the TA1 bytes unchanged.
- Any change to `readIsa` or to how inbound ISAs are accepted.
- CONTRL (WP-308a).

## Size
About 300 to 500 changed lines with tests and goldens.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
