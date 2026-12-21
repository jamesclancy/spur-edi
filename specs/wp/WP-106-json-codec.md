# WP-106: JSON codec
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-102
Requirements: REQ-GRM-004, REQ-GRM-006, REQ-GRM-009 (UTF-8 default, BOM), REQ-GRM-014; section 9 JSON extras ("field names as keys, records as objects or arrays"); section 3 (a JSON document is one JSON root)

## Goal
JSON documents parse into section 9 trees and serialize back through the `EditypeCodec` interface in two modes: grammar-driven, where the grammar's records and fields decide the tree, and schemaless, where no grammar is given and the JSON shape alone builds the tree. Output is deterministic, so the same tree always yields the same bytes.

## Inputs
- Section 9 JSON extras; Q-029 (decided: tree shape, including how schemaless JSON maps to a tree). Follow its decision, which confirms the conservative reading.
- WP-102 `EditypeCodec`, `TreeBuilder`, issue type.
- Sample grammar `packages/grammar-packs/samples/json/acme_order_v1.sample.json` (WP-006).
- WP-101 golden harness.

## Deliverables
- `src/codecs/json/`: tokenizer and writer implementing `EditypeCodec` for `json`, registered in the codec registry.
- Grammar-driven mode: object keys map to field ids; nested objects and arrays map to records and repeated records as the grammar's structure says; unknown keys follow `strictness.unknownRecord`; JSON numbers keep their exact text in the tree (no float conversion, REQ-CON-005) and are written as JSON numbers for `N` and `R` fields.
- Schemaless mode: a tree built from the JSON shape alone per Q-029 (an object becomes a node; scalar members become fields keyed by member name; object members become child nodes with `rec` = member name; arrays become repeated child nodes with the array's member name; a top-level array becomes repeated children of the root), and written back to the same JSON shape.
- UTF-8 decode with BOM removal (a JSON-specific subset of REQ-GRM-009; no dependency on WP-103, matching the section 18 dependency list).
- Output: compact by default, key order taken from the grammar (grammar-driven) or the input order (schemaless); a pretty option.
- Golden cases in `packages/test-fixtures/json/<case>/` for both modes.

## Acceptance criteria
- [ ] AC1 Grammar-driven: the sample grammar's order document parses into the expected tree (records, groups, repeated lines) and serializes to the expected bytes (section 9, section 18 minimum).
- [ ] AC2 Schemaless: an arbitrary JSON document with nested objects, arrays and scalars parses into a tree per Q-029 and serializes back to JSON that is deep-equal to the input (section 18 minimum).
- [ ] AC3 A number such as `12345678901234567890.123456789` keeps every digit through parse and serialize (REQ-CON-005, REQ-GRM-006).
- [ ] AC4 Invalid JSON yields `PARSE_SYNTAX` with line number and byte offset; an unknown key under `unknownRecord: error` yields `PARSE_STRUCTURE` with node path (REQ-GRM-004).
- [ ] AC5 Round trip: valid golden inputs are semantically equal after parse and serialize; canonical inputs are byte-equal (REQ-GRM-006).
- [ ] AC6 At least eight golden cases across both modes pass through the WP-101 harness (section 17 Golden).
- [ ] AC7 90% lines and branches for the codec module (section 17).

## Test plan
- Unit tests per mode; golden cases; a fast-check property: any generated JSON value round-trips in schemaless mode.

## Out of scope
- JSON Schema import or generation of grammars from JSON samples (not in the spec).
- Field validation (WP-110); property suites across codecs (WP-112); benchmarks (WP-113).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
