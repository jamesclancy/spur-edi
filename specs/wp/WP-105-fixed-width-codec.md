# WP-105: Fixed-width codec
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-102, WP-103
Requirements: REQ-GRM-004, REQ-GRM-005, REQ-GRM-006, REQ-GRM-009, REQ-GRM-010, REQ-GRM-014; section 9 fixed-width extras (`syntax.recordId: { start, length }`, record `recordId` value, field `start`, `length`, `pad`, `align`)

## Goal
Fixed-width files parse into section 9 trees and serialize back through the `EditypeCodec` interface. Each line's record is identified by the value at `syntax.recordId`, fields are cut by `start` and `length`, and padding and alignment are removed on read and applied on write. Length errors follow the grammar's strictness, and canonical input round-trips byte for byte.

## Inputs
- Section 9 fixed-width extras; Q-018 (decided): `recordId.start` and field `start` count from 1.
- WP-102 `EditypeCodec`, `TreeBuilder`, issue type; WP-103 charset and decimal helpers.
- Sample grammar `packages/grammar-packs/samples/fixed/acme_order_v1.sample.yaml` (WP-006).
- WP-101 golden harness.

## Deliverables
- `src/codecs/fixed/`: tokenizer and writer implementing `EditypeCodec` for `fixed`, registered in the codec registry.
- Tokenizer: incremental line reading (REQ-GRM-005), LF and CRLF; record id from `syntax.recordId` matched against each record's `recordId`; fields cut by `start`/`length`; pad characters stripped according to `align` (left-aligned strips trailing pad, right-aligned strips leading pad); a line shorter or longer than its record layout reported under `strictness.length`.
- Writer: values padded with the field's `pad` and aligned by `align`; a value longer than `length` is a `SERIALIZE_INVALID` issue, never silently truncated; numbers formatted through WP-103.
- Golden cases in `packages/test-fixtures/fixed/<case>/`.

## Acceptance criteria
- [ ] AC1 Record id by position: lines whose columns 1 to 3 hold `HDR` and `LIN` map to the matching records and the grammar's group; an unmatched id yields `PARSE_STRUCTURE` with line number and byte offset (section 9, REQ-GRM-004, section 18 minimum).
- [ ] AC2 Padding and alignment: a left-aligned space-padded text field and a right-aligned zero-padded numeric field read without padding and write back with it (section 9, section 18 minimum).
- [ ] AC3 A short line under `strictness.length: error` gives an error and under `warn` a warning, each with line number and byte offset (REQ-GRM-004).
- [ ] AC4 Writing a value longer than its field fails with `SERIALIZE_INVALID` naming the record and field address (REQ-GRM-010).
- [ ] AC5 Round trip: valid golden inputs are semantically equal after parse and serialize; canonical inputs are byte-equal (REQ-GRM-006).
- [ ] AC6 At least eight golden cases, including each AC1 to AC4 behaviour and one ISO-8859-1 file, pass through the WP-101 harness (section 17 Golden).
- [ ] AC7 90% lines and branches for the codec module (section 17).

## Test plan
- Unit tests for slicing, padding and alignment; golden cases; a fast-check property over generated values within each field's length.

## Out of scope
- Field type and code validation (WP-110); property suites across codecs (WP-112); benchmarks (WP-113).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
