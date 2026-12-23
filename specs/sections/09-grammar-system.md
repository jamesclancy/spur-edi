# 9. Grammar system

A grammar is a declarative YAML or JSON document with three parts: syntax (how bytes are split), structure (which records may appear, how often, in which groups) and records (the fields in each record). One engine reads every grammar; codecs per editype only tokenize and write.

## Grammar document

```yaml
grammar: 1                   # schema version of this document format
editype: edifact
messageType: ORDERS_D96A
version: 3
extends: null                # or a grammar ref; see overlays below
title: Purchase order (UN/EDIFACT ORDERS, D.96A)
description: Buyer to seller order for goods or services.
syntax:
  charset: UNOC               # EDIFACT syntax id, mapped to ISO-8859-1
  separators: { segment: "'", element: "+", component: ":", repetition: "*", release: "?" }
  decimalMark: "."
  strictness: { unknownRecord: error, length: error, mandatory: error, codes: warn }
envelope: { kind: edifact, documentStart: UNH, documentEnd: UNT }
structure:
  - { record: UNH, min: 1, max: 1 }
  - { record: BGM, min: 1, max: 1 }
  - { record: DTM, min: 1, max: 35 }
  - group: SG2
    title: Parties
    description: Buyer, supplier, delivery and invoice parties. One NAD per party.
    max: 99
    children:
      - { record: NAD, min: 1, max: 1 }
      - { record: LOC, max: 25 }
  - group: SG25
    title: Order lines
    max: 200000
    children:
      - { record: LIN, min: 1, max: 1 }
      - { record: QTY, max: 99 }
  - { record: UNT, min: 1, max: 1 }
records:
  BGM:
    title: Beginning of message
    description: Identifies the document type and the order number.
    fields:
      - id: C002
        title: Document name
        composite:
          - { id: "1001", title: Document name code, type: AN, max: 3, codes: edifact_1001, usage: required, example: "220" }
          - { id: "1131", type: AN, max: 3, usage: not-used }
      - id: "1004"
        title: Document number
        type: AN
        max: 35
        usage: required
        description: The buyer's order number. Most mappings use it as the business reference.
        example: PO-2026-00042
      - { id: "1225", title: Message function code, type: AN, max: 3, codes: edifact_1225, notes: "9 = original, 5 = replacement" }
```

- `extends` is null or a grammar ref: a string `"<editype>/<messageType>@<version>"` (the `@<version>` part optional) or an object `{ editype, messageType, version? }`.
- `structure` nodes: `record` (a record id) or `group` (a named list of `children`). `min` defaults to 0, `max` to 1. The first child of a group identifies the group.
- Field properties: `id`, `name` (optional machine name; no effect on parsing or output in v1), `type`, `req` (bool), `min`, `max`, `decimals`, `format` (dates and times), `codes` (code list for validation), `repeat` (max repetitions), `composite` (sub-fields).
- Field types: `AN` text, `A` letters, `N` integer with implied decimals (X12 `N2` style), `R` decimal, `ID` code, `DT` date, `TM` time, `B` binary.
- Per-editype extras: CSV `recordIdColumn`, `header`, `quote`, `delimiter`; fixed `recordId: { start, length }` and field `start`/`length`, `pad`, `align`; XML `root`, `namespaces`, attribute fields as `@name`; JSON field names as keys, records as objects or arrays. X12 (optional, CR-028): `syntax.transactionSetId`, the ST01 value the reader checks each ST against, and `syntax.x12Version` (`00401` or `00501`).
- The example above shows the document shape and is valid against `grammar.v1.json`. It defines only `BGM` in `records`, so the loader (`parseGrammar`), which requires every record named in `structure` of a base grammar to exist in `records`, rejects it as written (Q-018).
- Positions count from 1: fixed `recordId.start` and field `start`, and CSV `recordIdColumn` (Q-018).
- `envelope` is optional; CSV, fixed, XML and JSON grammars have none. When present it needs `kind` (`edifact` or `x12`), `documentStart` and `documentEnd` (Q-018).
- `example` is a string; quote numeric examples in YAML, as in `example: "220"` (Q-018).

## Documentation in grammars

Grammars carry their own help text, so whoever writes a mapping sees what each record and field means, whether it is needed, and what a value looks like, right where they work.

- Any grammar, group, record, composite or field MAY carry `title` (short name), `description` (Markdown), `usage` (`required`, `recommended`, `optional`, `not-used`), `example`, `notes`, `seeAlso` (links) and `deprecated` (`{ reason }`).
- `usage` is implementation-guide guidance, separate from `req` and `min`, which the validator enforces. A field can be optional in the standard yet `required` for one partner.
- Code lists hold a meaning per code, so any field with `codes` can show each allowed value with its meaning.
- Validation ignores documentation properties. Changing them never changes parsing or output.

## Tree model

The parsed form of any document, whatever the editype. Values stay strings so nothing loses precision; typed accessors convert.

```ts
type FieldValue = string | string[] | { [subField: string]: string };
interface Node { rec: string; f: Record<string, FieldValue>; c?: Node[] }
// field address: '1004' (simple) or 'C002.1001' (composite.sub). Repeats: 'C516[1].5025'.
```

## Paths

Paths select nodes from the document root or relative to a node. Grammar group names are steps. Filters compare a field to a literal.

```text
path    := step ('/' step)*
step    := NAME filter* index?
filter  := '[' fieldAddr ('=' | '!=') literal ']'
index   := '[' (INT | 'last') ']'
examples: BGM   SG25/LIN   SG25/LIN[1082=10]/QTY[C186.6063=21]   DTM[C507.2005=137]   SG2[last]/NAD
```

## Requirements

- REQ-GRM-001 The grammar JSON Schema `packages/grammar/schema/grammar.v1.json` is a frozen contract. Every grammar loads through it.
- REQ-GRM-002 Overlays: `extends` merges a base grammar. Syntax merges key by key, records replace by id, structure replaces whole. Used for partner-specific variants.
- REQ-GRM-003 The loader compiles structure into an automaton once and caches it by checksum. Matching is linear in the number of records.
- REQ-GRM-004 Errors carry code, record id, node path (`SG25[3]/QTY[1]`), field address, segment or line number and byte offset. Strictness settings decide error versus warning. Every codec keeps at most 1,000 issues per parse; later issues are counted into one summary issue at the end that carries the worst severity of those it counts. The issue that stops reading (node limit, record cap, oversize segment, malformed envelope) is always kept, past the limit too. Each streaming codec bounds the tree node count itself with a conservative bound: it may stop a little before the tree would pass `MAX_TREE_NODES`, never after (Q-183).
- REQ-GRM-005 Parsers stream. Peak memory of the codec's tokenizing stays under four times file size for EDIFACT, X12, CSV and fixed. The tree the structure engine builds is bound by the tree contract (`MAX_TREE_NODES`), not by this factor, and the parse stage parses one document at a time, so only one document's tree is live (Q-191).
- REQ-GRM-006 Round trip: parse then serialize with the same grammar gives a semantically equal document, and byte-equal output for canonical input.
- REQ-GRM-007 EDIFACT envelope: detect `UNA`, honour the release character, parse `UNB`/`UNZ`, optional `UNG`/`UNE`, check `UNT` segment counts, `UNZ` message counts and reference matches.
- REQ-GRM-008 X12 envelope: read separators from the fixed-width ISA, parse `GS`/`GE` and `ST`/`SE`, check counts and control number matches.
- REQ-GRM-009 Charsets: EDIFACT UNOA to UNOY, X12 basic and extended, XML prolog encoding, UTF-8 default, BOM handling. Characters outside the charset are a `FIELD_INVALID` error on write.
- REQ-GRM-010 Serialization fills counts (`UNT`, `SE`), formats numbers per field type and decimal mark, escapes separators with the release character, and omits trailing empty fields and components.
- REQ-GRM-011 `tools/edifact-importer` reads UNECE UN/EDIFACT directory files (message, segment, composite, element and code lists) and generates one grammar per message, plus code lists. D96A first, then D01B. Output is reproducible and committed with a manifest naming the source release.
- REQ-GRM-012 X12: Spur ships envelope grammars only until licensing is settled (section 20). An importer accepts customer-supplied definitions in a documented CSV or JSON template. The X12 syntax (separators, ISA layout, envelope nesting, counts) is not the licensed part; ASC X12's transaction-set definitions, segment and element dictionaries and code lists are. Samples and tests may wrap an invented, clearly fictional transaction set with invented segment ids in a real envelope.
- REQ-GRM-013 Grammars generate TypeScript types (`Paths<'ORDERS_D96A'>`, field unions) used by the mapping editor for completion and type checks. SHOULD for v1.

* REQ-GRM-014 Codecs sit behind the `EditypeCodec` interface so a Rust implementation can replace them without touching callers. WP-113 benchmarks each codec on a 1,024 MB arm64 Lambda (MB per second, peak memory, documents per second for 5 KB ORDERS messages). Gate G1 uses the result to settle decision D-01.

- REQ-GRM-015 The grammar schema defines the documentation properties for every node type. Descriptions are Markdown up to 4,000 characters, rendered sanitised.
- REQ-GRM-016 The EDIFACT importer copies the directory’s names and descriptions for messages, segments, composites, elements and codes into `title`, `description` and code-list meanings.
- REQ-GRM-017 Overlays (`extends`) may add or replace documentation without touching structure, so a partner’s implementation notes live in a partner overlay. The editor shows which layer each note came from.
- REQ-GRM-018 Grammar-generated TypeScript types carry the documentation as JSDoc, so editor hover and completion show title, usage, description, example and code meanings.
- REQ-GRM-019 A reference page per message type (HTML or Markdown) can be generated from the same fields, for sharing with partners and onboarding mappers.
