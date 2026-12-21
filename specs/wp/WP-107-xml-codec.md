# WP-107: XML codec, streaming
Phase: P1 · Packages: packages/edi-core, packages/test-fixtures · Depends on: WP-102, WP-103
Requirements: REQ-GRM-004, REQ-GRM-006, REQ-GRM-009 (XML prolog encoding), REQ-GRM-010, REQ-GRM-014; section 9 XML extras (`root`, `namespaces`, attribute fields as `@name`); section 3 (an XML document is one XML root)

## Goal
XML documents parse into section 9 trees with a streaming parser and serialize back through the `EditypeCodec` interface. Namespaces are resolved through the grammar's prefix table, attributes are fields named `@name`, and output is available pretty-printed or compact. Encoding comes from the XML prolog.

## Inputs
- Section 9 XML extras; Q-029 (decided: how elements map to records and fields, and how namespaced names appear in the tree as `prefix:local` resolved through `syntax.namespaces`).
- ADR-011 (accepted): `saxes` is the chosen streaming XML parser, subject to the license gate.
- WP-102 `EditypeCodec`, `TreeBuilder`, issue type; WP-103 charset (prolog encoding, BOM) and decimal helpers.
- Sample grammar `packages/grammar-packs/samples/xml/acme_order_v1.sample.yaml` (WP-006).
- WP-101 golden harness.

## Deliverables
- `src/codecs/xml/`: tokenizer on `saxes` and writer implementing `EditypeCodec` for `xml`, registered in the codec registry.
- Tokenizer: streaming events to record tokens; root element checked against `syntax.root`; namespace URIs matched through `syntax.namespaces`, so a document using a different prefix for the same URI parses the same; attributes become `@name` fields; text content becomes field values; CDATA and entities decoded; line, column and byte offset tracked for issues.
- Writer: declared namespaces emitted on the root; escaping of `&`, `<`, `>`, quotes in attributes; characters outside the output charset reported through WP-103 (`FIELD_INVALID`); `pretty` (indented) and `compact` (no insignificant whitespace) modes; prolog with the output encoding.
- Golden cases in `packages/test-fixtures/xml/<case>/`.

## Acceptance criteria
- [ ] AC1 Namespaces: a document using prefix `a:` and one using a default namespace for the same URI parse into the same tree, with `rec` holding the grammar's `prefix:local` name; output uses the grammar's prefixes (section 9, section 18 minimum, Q-029).
- [ ] AC2 Attributes: attributes appear as `@name` fields on read and are written as attributes, not elements (section 9, section 18 minimum).
- [ ] AC3 Pretty and compact output of the same tree are both valid XML and parse back into equal trees (section 18 minimum).
- [ ] AC4 An ISO-8859-1 prolog decodes correctly; a UTF-8 BOM is accepted (REQ-GRM-009).
- [ ] AC5 Malformed XML yields `PARSE_SYNTAX` and a wrong root element `PARSE_STRUCTURE`, each with line number and byte offset (REQ-GRM-004).
- [ ] AC6 The parser streams: a test feeds a large document in small chunks and gets the same tree as a single-buffer parse (REQ-GRM-005 approach; the memory budget itself is measured in WP-113).
- [ ] AC7 Round trip: valid golden inputs are semantically equal after parse and serialize; canonical inputs are byte-equal (REQ-GRM-006).
- [ ] AC8 At least eight golden cases pass through the WP-101 harness (section 17 Golden); 90% lines and branches for the codec module (section 17).

## Test plan
- Unit tests for namespace resolution, attributes, escaping and both output modes; golden cases; a fast-check property over generated text and attribute values.

## Out of scope
- XML Schema (XSD) import or validation (not in the spec).
- Field validation (WP-110); property suites across codecs (WP-112); benchmarks (WP-113).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
