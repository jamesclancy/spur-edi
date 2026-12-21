# WP-108: EDIFACT codec and envelope
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-102, WP-103
Requirements: REQ-GRM-004, REQ-GRM-005, REQ-GRM-006, REQ-GRM-007, REQ-GRM-009, REQ-GRM-010, REQ-GRM-014; REQ-PRT-001 (envelope identifiers exposed for partner resolution); REQ-ENV-002 (UNA emission options, envelope header values); section 3 (Interchange, Document)

## Goal
UN/EDIFACT interchanges parse and serialize through the `EditypeCodec` interface. The codec detects `UNA` or applies default separators, honours the release character, parses `UNB`/`UNZ` and optional `UNG`/`UNE`, splits the interchange into `UNH`..`UNT` documents with byte ranges, and checks segment counts, message counts and reference matches (REQ-GRM-007). On write it fills counts, escapes separators and omits trailing empty elements and components (REQ-GRM-010). Envelope header values (sender and recipient with qualifiers, syntax identifier, references, test indicator) are exposed on read and accepted on write, so the engine can resolve partners and apply envelope profiles later.

## Inputs
- Section 9 (EDIFACT syntax block, `envelope: { kind: edifact, documentStart: UNH, documentEnd: UNT }`), REQ-GRM-007, REQ-GRM-009, REQ-GRM-010; section 12 REQ-PRT-001 and REQ-ENV-002.
- `edifactEnvelopeSettingsSchema` in `packages/domain/src/config/envelope.ts` for the shape of envelope settings (mapping profiles to header values is WP-306).
- WP-102 `EditypeCodec`, `TreeBuilder`, issue type; WP-103 charset table (UNB syntax identifier to encoding) and decimal helpers.
- Sample grammar `packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml` (WP-006).
- Allowed sources: UNECE UN/EDIFACT syntax and directory documentation. No third-party translator code or grammars (section 1).

## Deliverables
- `src/codecs/edifact/`: tokenizer and writer implementing `EditypeCodec` for `edifact`, registered in the codec registry.
- Tokenizer: incremental (REQ-GRM-005); `UNA` service string advice read when present, defaults otherwise; release character handling for every separator and itself; segment, element, component and repetition splitting into the section 9 tree's field addresses (`1004`, `C002.1001`, repeats); charset chosen from the `UNB` syntax identifier through WP-103; line breaks between segments tolerated.
- Envelope: `UNB`/`UNZ`, optional `UNG`/`UNE`, document split at `UNH`/`UNT` with byte offset and length per document; checks: `UNT` segment count, `UNZ` count (messages, or groups when `UNG` is used), `UNE` message count, `UNB`/`UNZ` reference match, `UNG`/`UNE` reference match, `UNH`/`UNT` reference match. Failures are `ENVELOPE_INVALID` issues with segment number and byte offset.
- Envelope information returned with each parse: sender and recipient identifiers with qualifiers, syntax identifier and version, interchange and group references, application reference, test indicator, and per document the message reference and message type (REQ-PRT-001).
- Writer: serializes documents into an interchange from given envelope header values; fills `UNT`, `UNE` and `UNZ` counts (REQ-GRM-010); escapes separators with the release character; omits trailing empty elements and components; `UNA` emission `always`, `never` or `when non-default` (REQ-ENV-002).
- Golden cases in `packages/test-fixtures/edifact/<case>/` with invented business content.

## Acceptance criteria
- [ ] AC1 `UNA`: an interchange with a `UNA` using non-default separators parses the same tree as its default-separator twin; without `UNA` the defaults apply (REQ-GRM-007, section 18 minimum).
- [ ] AC2 Release character: values containing `?+`, `?:`, `?'`, `??` (and the custom release character from a `UNA`) parse to the unescaped value and are escaped again on write (REQ-GRM-007, REQ-GRM-010, section 18 minimum).
- [ ] AC3 Counts: a wrong `UNT` segment count, a wrong `UNZ` count and a wrong `UNE` count each yield `ENVELOPE_INVALID` with segment number and byte offset (REQ-GRM-007, section 18 minimum).
- [ ] AC4 References: mismatched `UNB`/`UNZ`, `UNG`/`UNE` and `UNH`/`UNT` references each yield `ENVELOPE_INVALID` (REQ-GRM-007, section 18 minimum).
- [ ] AC5 An interchange with three `ORDERS` messages yields three documents whose byte ranges slice exactly the `UNH`..`UNT` bytes of the input, and envelope information with sender and recipient qualifiers (REQ-PRT-001, section 8 parse stage).
- [ ] AC6 Writing fills `UNT`, `UNE` and `UNZ` counts, omits trailing empty elements and components, and emits `UNA` according to each of the three options (REQ-GRM-010, REQ-ENV-002).
- [ ] AC7 A `UNOA` interchange containing a lower-case letter on write yields `FIELD_INVALID`; a `UNOC` interchange decodes Latin-1 characters correctly (REQ-GRM-009).
- [ ] AC8 Round trip: valid golden interchanges are semantically equal after parse and serialize; canonical inputs are byte-equal (REQ-GRM-006).
- [ ] AC9 At least ten golden cases, covering AC1 to AC7, pass through the WP-101 harness (section 17 Golden); 90% lines and branches for the codec module (section 17).

## Test plan
- Unit tests for the tokenizer, release handling, envelope checks and writer; golden cases on the sample ORDERS grammar; a fast-check property: any generated value containing separators round-trips through escape and unescape.

## Out of scope
- `CONTRL` generation and matching (WP-308); control number allocation (WP-306); partner lookup (WP-303).
- The envelope scan fast path and benchmarks (WP-113); the D96A grammar pack (WP-111).
- Field validation (WP-110).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
