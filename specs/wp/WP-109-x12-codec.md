# WP-109: X12 codec and envelope
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-102, WP-103
Requirements: REQ-GRM-004, REQ-GRM-005, REQ-GRM-006, REQ-GRM-008, REQ-GRM-009, REQ-GRM-010, REQ-GRM-012, REQ-GRM-014; REQ-PRT-001 (ISA05 to ISA08, GS02/03 exposed); REQ-ENV-001 (envelope header values, ISA15 from the test flag), REQ-ENV-003 (ISA13 nine digits); section 3 (Interchange, Document)

## Goal
X12 interchanges parse and serialize through the `EditypeCodec` interface. The codec reads the separators from the fixed-width `ISA` segment, parses `GS`/`GE` and `ST`/`SE`, splits the interchange into `ST`..`SE` documents with byte ranges, and checks counts and control number matches (REQ-GRM-008). On write it lays out the `ISA` at its fixed width, fills counts and control numbers given to it, and omits trailing empty elements. No ASC X12 transaction-set definitions are used: samples and tests wrap the invented `ZZ_DEMO_ORDER` transaction set in a real envelope (REQ-GRM-012).

## Inputs
- Section 9, REQ-GRM-008, REQ-GRM-012; section 12 REQ-PRT-001, REQ-ENV-001, REQ-ENV-003.
- ADR-012 and Q-007 (decided): envelope grammars only; invented transaction sets with invented segment ids in samples and tests.
- `x12EnvelopeSettingsSchema` and `X12_VERSIONS` in `packages/domain/src/config/envelope.ts`.
- WP-102 `EditypeCodec`, `TreeBuilder`, issue type; WP-103 X12 basic and extended character checks and decimal helpers (`N` implied decimals).
- Sample grammar `packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml` (WP-006).

## Deliverables
- `src/codecs/x12/`: tokenizer and writer implementing `EditypeCodec` for `x12`, registered in the codec registry.
- Separator detection from the fixed-width `ISA`: element separator at the fourth character, repetition separator (ISA11, for versions that define it), component separator (ISA16) and segment terminator (the character after ISA16), with optional line breaks after terminators tolerated.
- Envelope: `ISA`/`IEA`, `GS`/`GE`, `ST`/`SE`; checks: `SE01` segment count, `GE01` transaction set count, `IEA01` group count, and control number matches `ISA13`=`IEA02`, `GS06`=`GE02`, `ST02`=`SE02`. Failures are `ENVELOPE_INVALID` issues with segment number and byte offset. A malformed `ISA` (wrong length or separators) is `ENVELOPE_INVALID`.
- Envelope information returned with each parse: ISA05/ISA06 and ISA07/ISA08 qualifiers and ids, GS02/GS03, ISA13, GS06, ISA15 usage indicator, version, and per document the transaction set id and ST02 (REQ-PRT-001).
- Writer: serializes documents into an interchange from given envelope header values; pads ISA fields to their fixed widths with `ISA13` as nine digits (REQ-ENV-003); fills `SE01`, `GE01`, `IEA01`; omits trailing empty elements and components (REQ-GRM-010); characters outside the selected X12 character set are `FIELD_INVALID` (REQ-GRM-009).
- Golden cases in `packages/test-fixtures/x12/<case>/`, all using invented transaction sets and segment ids in the body.

## Acceptance criteria
- [ ] AC1 Separator detection: interchanges using `*`/`~`/`>` and `|`/`\n`/`^` parse into the same tree apart from the separator fields ISA11 and ISA16 (REQ-GRM-008, section 18 minimum "ISA separator detection", Q-175).
- [ ] AC2 Counts: a wrong `SE01`, `GE01` and `IEA01` each yield `ENVELOPE_INVALID` with segment number and byte offset (REQ-GRM-008, section 18 minimum).
- [ ] AC3 Control numbers: mismatched `ISA13`/`IEA02`, `GS06`/`GE02` and `ST02`/`SE02` each yield `ENVELOPE_INVALID` (REQ-GRM-008, section 18 minimum).
- [ ] AC4 An `ISA` shorter than its fixed width yields `ENVELOPE_INVALID` without throwing (REQ-GRM-004, REQ-GRM-008).
- [ ] AC5 An interchange with two groups and three transaction sets yields three documents whose byte ranges slice exactly the `ST`..`SE` bytes, plus envelope information with ISA and GS identifiers (REQ-PRT-001, section 8 parse stage).
- [ ] AC6 Writing produces a fixed-width `ISA` with `ISA13` as nine digits, fills `SE01`, `GE01` and `IEA01`, and maps the test flag to ISA15 `T` or `P` (REQ-ENV-001, REQ-ENV-003, REQ-GRM-010).
- [ ] AC7 Round trip: valid golden interchanges are semantically equal after parse and serialize; canonical inputs are byte-equal (REQ-GRM-006).
- [ ] AC8 A test scans every committed x12 golden input and fixture for segment ids outside the envelope set and the invented set declared by the sample grammar, so no real transaction-set content slips in (REQ-GRM-012).
- [ ] AC9 At least ten golden cases, covering AC1 to AC6, pass through the WP-101 harness (section 17 Golden); 90% lines and branches for the codec module (section 17).

## Test plan
- Unit tests for ISA parsing, envelope checks and writer; golden cases on the `ZZ_DEMO_ORDER` sample; a fast-check property over generated separator sets.

## Out of scope
- Importing customer-supplied X12 definitions and the template (WP-114, per Q-030); 997, 999 and TA1 generation and matching (WP-308); control number allocation (WP-306).
- The envelope scan fast path and benchmarks (WP-113); field validation (WP-110).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
