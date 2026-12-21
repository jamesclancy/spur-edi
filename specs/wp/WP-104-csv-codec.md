# WP-104: CSV codec
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-102, WP-103
Requirements: REQ-GRM-004, REQ-GRM-005, REQ-GRM-006, REQ-GRM-009, REQ-GRM-010, REQ-GRM-014; section 9 CSV extras (`recordIdColumn`, `header`, `quote`, `delimiter`); section 3 (a CSV document is one CSV file)

## Goal
CSV files parse into section 9 trees and trees serialize back to CSV through the `EditypeCodec` interface, driven only by the grammar: delimiter, quote character, optional header row and an optional record-type column that selects the record for each line. Errors carry line numbers and byte offsets, and canonical input round-trips byte for byte.

## Inputs
- Section 9 CSV extras; Q-018 (decided): `recordIdColumn` counts from 1.
- WP-102 `EditypeCodec`, `TreeBuilder`, issue type, `parseDocument` / `serializeDocument`; WP-103 charset and decimal helpers.
- Sample grammar `packages/grammar-packs/samples/csv/acme_order_v1.sample.yaml` (WP-006).
- WP-101 golden harness in `packages/test-fixtures`.

## Deliverables
- `src/codecs/csv/`: tokenizer and writer implementing `EditypeCodec` for `csv`, registered in the codec registry.
- Tokenizer: incremental over the decoded input (REQ-GRM-005); configurable delimiter and quote; quoted fields with embedded delimiters, quotes (doubled) and line breaks; LF and CRLF line endings; optional header row skipped on read; record id taken from `recordIdColumn` when set, otherwise the grammar's single record; fields mapped to the record's field ids by column order.
- Writer: header row when `header` is set, quoting only where needed, the line ending of canonical output (documented in the module), numbers formatted through WP-103.
- Golden cases in `packages/test-fixtures/csv/<case>/`.

## Acceptance criteria
- [ ] AC1 Header handling: with `header: true` the first line is not parsed as data and is written on serialize; with `header: false` every line is data (section 9, section 18 minimum).
- [ ] AC2 Quoting: fields containing the delimiter, the quote character or a line break parse correctly and are re-quoted on write; a custom delimiter (`;`) and quote (`'`) from the grammar are honoured (section 18 minimum).
- [ ] AC3 Record-type column: with `recordIdColumn: 1`, lines `H,...` and `L,...` map to the header and line records and build the grammar's group structure; an unknown record id yields `PARSE_STRUCTURE` with line number and byte offset (REQ-GRM-004, section 18 minimum).
- [ ] AC4 An unterminated quoted field yields `PARSE_SYNTAX` with line number and byte offset (REQ-GRM-004).
- [ ] AC5 Round trip: every valid golden input parses and serializes to a semantically equal document, and canonical inputs serialize byte-equal (REQ-GRM-006).
- [ ] AC6 At least eight golden cases, including one per AC1 to AC4 behaviour and one ISO-8859-1 file, pass through the WP-101 harness (section 17 Golden).
- [ ] AC7 90% lines and branches for the codec module (section 17).

## Test plan
- Unit tests for the tokenizer state machine and writer; golden cases; a fast-check property that any generated cell text survives write then read.
- Test names carry ids, for example `REQ-GRM-006 csv canonical round trip is byte-equal`.

## Out of scope
- Field validation beyond structure (WP-110); cross-codec property suites (WP-112); benchmarks (WP-113).
- Editype sniffing and the parse stage (P3).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
