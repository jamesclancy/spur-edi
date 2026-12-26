# CR-043: The v1.1 editypes `idoc`, `tradacoms`, `xlsx` and `template` in the frozen contracts

Raised by: Planner (P7), from section 18 ("P7 (v1.1) adds the `idoc`, `tradacoms`, `xlsx` and `template` editypes") and Q-014 point 3 · Date: 2026-12-26 · Status: approved
Frozen contracts: `packages/grammar/schema/grammar.v1.json` (and its `CHECKSUM`), `apps/api/schema.graphql` (`Editype`), `packages/mapping-sdk/index.d.ts` (`Editype`, and its API report), `packages/ports/src/tracking.ts` (`ControlNumberKey.standard`). `packages/db/schema` does not change (editype columns are `text`). `packages/tracking/src/keys.ts` does not change (it already takes `standard: string`).
Blocks: WP-701 (applies this CR), and through it WP-702 to WP-706.
Spec refs: section 2 capability catalogue (editypes in v1.1); section 9 (grammar document, per-editype extras, REQ-GRM-001, REQ-GRM-004 to REQ-GRM-010, REQ-GRM-012, REQ-GRM-014); section 8 stage 2 (`auto` sniffing); section 10 (SDK `Editype`); section 12 (envelope profiles, REQ-ENV-003 to REQ-ENV-005); section 13 (`Editype` enum); Q-014 point 3 (the union stays closed until v1.1); ADR-012; Q-740 to Q-744

## Problem
Section 2 and section 18 schedule four editypes for v1.1. The closed lists of editypes are frozen
(Q-014 point 3 kept the SDK union closed on purpose):

| Where | Today |
| --- | --- |
| `grammar.v1.json` `$defs.editype` | `edifact`, `x12`, `xml`, `json`, `csv`, `fixed`, `raw` |
| `grammar.v1.json` `$defs.envelope.kind` | `edifact`, `x12` |
| `grammar.v1.json` `$defs.syntax` | no property for a worksheet, a segment tag separator or a template text; `additionalProperties: false` |
| `schema.graphql` `enum Editype` | the seven v1 values |
| `mapping-sdk/index.d.ts` `Editype` | the seven v1 literals |
| `ports/src/tracking.ts` `ControlNumberKey.standard` | `'x12' \| 'edifact'` |

`packages/domain/src/vocab.ts` (`EDITYPES`, not frozen) feeds the ports' `Editype`, so it changes with
them.

Section 9 also says nothing about how the four editypes are read and written. Q-740 to Q-744 ask
for that text; this CR names the contract changes the recommended answers need, so the spec owner
can decide both together.

## Proposed changes

### 1. `grammar.v1.json`
- `$defs.editype.enum` adds `idoc`, `tradacoms`, `xlsx`, `template`.
- `$defs.envelope.properties.kind.enum` adds `tradacoms` (document start `MHD`, end `MTR`) and `idoc`
  (document start: the control record id the grammar names, Q-742).
- `$defs.syntax.separators` adds `tag`: the single character between a segment tag and its first
  element (TRADACOMS `=`, Q-741).
- `$defs.syntax` adds:
  - `sheet`: xlsx, the worksheet to read and write, a name (string, 1 to 31 characters) or a 1-based
    index (integer). Default: the first sheet (Q-743). `header` and `recordIdColumn` apply to xlsx as to
    CSV.
  - `template`: template, the template text, at most 64 KiB (Q-744).
- One `allOf` rule: `editype: template` requires `syntax.template`; another refuses `envelope` for
  `xlsx` and `template`.

### 2. `apps/api/schema.graphql`
`enum Editype` adds `IDOC`, `TRADACOMS`, `XLSX`, `TEMPLATE`.

### 3. `packages/mapping-sdk/index.d.ts`
`Editype` adds `'idoc' | 'tradacoms' | 'xlsx' | 'template'`. The doc comment changes from "The seven v1
editypes" to "The editypes of v1.1". Widening a union is not breaking for scripts that only read it.

### 4. `packages/ports/src/tracking.ts`
`ControlNumberKey.standard` becomes `'x12' | 'edifact' | 'tradacoms'`, so the inbound duplicate check
of REQ-ENV-004 covers the TRADACOMS transmission reference (Q-741). IDoc numbers are not tracked as
control numbers (Q-742).

### 5. Section 9 and section 8 text (spec owner's files)
- Section 9 "Per-editype extras" gains one bullet per new editype, from the decided Q-741 to Q-744.
- Section 8 stage 2 sniffing adds: `STX=` means TRADACOMS, `EDI_DC40` at offset 0 means IDoc, the
  zip signature `PK\x03\x04` means xlsx. `template` is never sniffed (write only, Q-744).
- REQ-GRM-005's streaming factor stays limited to EDIFACT, X12, CSV and fixed; TRADACOMS and IDoc
  join that list, xlsx does not (a zip has to be read as a whole, Q-743).

## Options
- **A. All four editypes in one CR (recommended).** One contract change, one SDL and API report
  update; the codec packages then run in parallel.
- **B. One CR per editype.** Smaller decisions, but four rounds of frozen-file edits, checksum and report
  updates, each conflicting with the next.
- **C. Open the unions (`string & {}`).** Rejected in Q-014 point 3 for v1; it would also lose
  exhaustiveness checks in the engine and console.

## Recommendation
Option A, with the syntax properties named above; each can be dropped if its question is answered
otherwise.

## Frozen contracts

| Contract | Change |
| --- | --- |
| `packages/grammar/schema/grammar.v1.json`, `CHECKSUM` | editype and envelope kind enums, `separators.tag`, `syntax.sheet`, `syntax.template`, two `allOf` rules |
| `apps/api/schema.graphql` | four `Editype` values |
| `packages/mapping-sdk/index.d.ts` | four `Editype` literals |
| `packages/ports/src/tracking.ts` | `ControlNumberKey.standard` adds `tradacoms` |
| `packages/db/schema`, `packages/tracking/src/keys.ts` | None |

## Compatibility
- Every grammar valid today stays valid (additions only).
- The emitted SDL, the SDK API report and the grammar checksum change; the golden suite does not.
- Exhaustive `switch` statements over `Editype` in the engine, console and typegen must handle the new
  values; WP-701 makes each refuse an editype without a registered codec with `CONFIG_INVALID`, so
  the contract can land before the codecs.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Sources** for TRADACOMS and IDoc syntax under the clean-room rule: Q-740.
3. **Per-editype semantics:** Q-741 (TRADACOMS), Q-742 (IDoc), Q-743 (xlsx), Q-744 (template).

## Decision
Approved by the spec owner (Clancy) on 2026-12-26.
