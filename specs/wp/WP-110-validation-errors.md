# WP-110: Validation error model and messages
Phase: P1 · Packages: packages/edi-core · Depends on: WP-102
Requirements: REQ-GRM-004, REQ-CL-002, REQ-ENG-007 (codes, severity), REQ-CON-004, REQ-CON-008 (no payload content in messages); section 9 field properties (`type`, `req`, `min`, `max`, `decimals`, `format`, `codes`, `repeat`) and `strictness` (`unknownRecord`, `length`, `mandatory`, `codes`); section 8 error codes

## Goal
One engine validates field values against the grammar for every editype, after the codec has tokenized and the structure automaton has built the tree (section 9: "One engine reads every grammar; codecs per editype only tokenize and write"). Every issue carries the REQ-GRM-004 fields, a section 8 error code, a severity decided by the grammar's strictness, and a clear message that names the rule broken without echoing payload content. The same validator checks output trees before serialization.

## Inputs
- Section 9 field properties, field types and strictness; REQ-GRM-004; section 8 error codes (`PARSE_SYNTAX`, `PARSE_STRUCTURE`, `FIELD_INVALID`, `ENVELOPE_INVALID`, `SERIALIZE_INVALID`) and REQ-ENG-007.
- WP-102 issue type, `TreeBuilder`, compiled grammar and the `parseDocument` / `serializeDocument` validation hook.
- `ERRORS` catalogue in `packages/domain/src/errors.ts` (WP-004) for codes, default severity and help text.
- `CompiledCodeList` in `packages/ports/src/config.ts`: code lists reach workers in the config snapshot (REQ-CL-003), so the validator takes an injected code-list lookup.
- Q-034 (decided: grammar semantics, `format` pattern language, `req` versus `min`, location fields on tree-only issues). Follow its decision, which confirms the conservative reading.

## Deliverables
- `src/validate/`: `validateTree(tree, grammar, { codeLists, mode: 'parse' | 'serialize' })` returning issues, plugged into the WP-102 façade hook.
- Checks (per Q-034): `req` presence of fields (strictness `mandatory`); `min` and `max` length in characters (strictness `length`); type rules for `AN`, `A`, `N`, `R`, `ID`, `DT`, `TM`, `B` (using WP-103 decimal parsing where present, otherwise a local check limited to syntax); `decimals`; `format` for `DT` and `TM` in the Q-034 token language (`CCYY`, `YY`, `MM`, `DD`, `HH`, `mm`, `SS`, literal characters); `repeat` as the maximum number of repetitions (default 1, no minimum beyond `req`); `codes` membership through the injected lookup (strictness `codes`, REQ-CL-002); composite sub-fields.
- `src/issues/catalogue.ts`: one entry per issue kind (for example `field.missing`, `field.tooLong`, `field.badType`, `field.badCode`, `record.unknown`, `record.tooMany`, `envelope.countMismatch`), each with its section 8 code, the strictness key that governs it (if any), and a message template that takes only grammar data (record id, field address, limits, code list id), never the field's value.
- Severity: `error` or `warning` from the grammar's `strictness`; kinds with no strictness key are always errors.
- Mode `serialize` maps field problems in output trees to `SERIALIZE_INVALID`.
- A formatter that renders an issue for logs and the UI from its structured fields.

## Acceptance criteria
- [ ] AC1 Every issue returned by `validateTree`, and every issue kind in the catalogue, carries code, record id, node path and field address; issues found while parsing also carry segment or line number and byte offset (REQ-GRM-004, section 18 minimum "Every error carries the fields in REQ-GRM-004"; location rules per Q-034).
- [ ] AC2 A table-driven test triggers each issue kind and asserts its section 8 code and message (REQ-ENG-007, REQ-CON-004).
- [ ] AC3 Strictness: for each of `unknownRecord`, `length`, `mandatory` and `codes`, the same input gives an error under `error` and a warning under `warn` (section 9 strictness).
- [ ] AC4 `codes` validation uses the injected code lists: a value absent from the list is reported, a present value is not, and a missing list is a `CONFIG_INVALID` issue (REQ-CL-002).
- [ ] AC5 No message contains the offending field value: a test validates fields holding a sentinel string and asserts no message or formatted issue contains it (REQ-CON-008).
- [ ] AC6 In `serialize` mode a missing required field in an output tree yields `SERIALIZE_INVALID` with node path and field address.
- [ ] AC7 90% lines and branches (section 17).
- [ ] AC8 `format` checks: with `format: CCYYMMDD`, `20261221` passes and `20261321` and `261221` fail; with `format: HHmm`, `2359` passes and `2460` fails (Q-034).
- [ ] AC9 Issues on a tree built without source bytes (for example a mapping's output tree) carry code, record id, node path and field address, and leave segment or line number and byte offset unset (REQ-GRM-004, Q-034).

## Test plan
- Table-driven unit tests per check and per strictness setting, using the WP-006 sample grammars and inline grammars; property test: a tree generated to satisfy the grammar yields no issues.

## Out of scope
- Codec-specific syntax and envelope issues, which codecs raise with this issue type (WP-104 to WP-109).
- Acknowledgement content built from issues (WP-308); UI rendering (WP-507).
- Translating messages into other languages (not in the spec).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
