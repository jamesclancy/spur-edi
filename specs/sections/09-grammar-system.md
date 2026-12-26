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

### TRADACOMS

Per-editype extras for `tradacoms` (Q-741). This section describes the syntax and the envelope only. Spur ships no TRADACOMS message definitions; customers supply grammars, and samples and tests wrap an invented message type, such as `WIDGET` version `1`, in a real envelope (Q-740).

- **Nesting.** A transmission runs from `STX` to `END`. It holds messages, each from `MHD` to `MTR`. Messages may be grouped in batches, each from `BAT` to `EOB`. A transmission without batches holds its messages directly.
- **Separators.** They are fixed, and no header changes them: segment terminator `'`, element separator `+`, component separator `:`, release character `?`. The tag separator `=` stands between a segment tag and its first element, as in `MHD=`. The grammar sets `syntax.separators` to `{ segment: "'", element: "+", component: ":", release: "?", tag: "=" }`.
- **Release character.** On read, `?` before a separator makes it literal data. On write, the writer puts `?` before every separator character in a value. Whether `?` also escapes itself and the `=` tag separator is not yet settled (SPEC-Q-825).
- **Documents.** A document is one message, `MHD` to `MTR`. Its message type joins the MHD type and version with `_`: an MHD type `WIDGET` with version `1` gives message type `WIDGET_1`. Header and trailer messages of a file are documents like any other. The reader treats a batch as a functional group. Envelope: `{ kind: tradacoms, documentStart: MHD, documentEnd: MTR }`.
- **Counts.** The reader checks each `MTR` segment count against the segments it read, and the `END` message count against the messages in the transmission. A mismatch is `ENVELOPE_INVALID` (REQ-GRM-004). The writer fills both counts. Not yet settled: whether the MTR count includes `MHD` and `MTR`, whether the END count includes messages inside batches, and whether `EOB` carries a count (SPEC-Q-825).
- **Envelope data.** From `STX` the engine reads the sender's and receiver's codes and names, the sender's and receiver's transmission references, the application reference and the transmission priority. It resolves partners from the sender and receiver codes, and checks the sender's transmission reference for duplicates (REQ-ENV-004). From each `MHD` it reads the message reference and the type and version. The syntax has no test indicator; the leg's test flag selects the profile (Q-741). The element and component that hold each of these values are not yet given here (SPEC-Q-825).
- **Detection.** `auto` takes `STX=` as TRADACOMS (section 8 stage 2).

Sources: no public page of the GS1 UK TRADACOMS manual could be reached. The spec owner named BIC's "UK Trade Transmission Structure (TRADACOMS)", https://bic.org.uk/wp-content/uploads/2023/01/WDO_UK-Trade-Transmission-Structure-TRADACOMS.pdf, but it has not yet been read (SPEC-Q-825). This text uses only Q-740, Q-741 and CR-043. The GS1 UK pages checked held no syntax: https://www.gs1uk.org/support/our-standards/standards-library/gs1-edi/tradacoms, https://www.gs1uk.org/insights/news/ending-support-for-tradacoms, https://www.gs1uk.org/knowledge-hub/standards/can-gs1-uk-support-me-with-tradacoms.

### SAP IDoc (flat file)

Per-editype extras for `idoc` (Q-742). `idoc` is the flat file of IDoc record type version 40 only; IDoc XML uses the `xml` editype and an XML grammar. This section describes the record layout and the envelope only. Spur ships no SAP IDoc type definitions; customers supply grammars, and samples and tests use an invented basic type, such as `ZWIDGET01`, inside a real control record (Q-740).

- **Records.** A file holds one or more IDocs, and each line is one record. An IDoc is one control record followed by its data records. A control record carries `EDI_DC40` in `TABNAM`. The data records belong to the IDoc whose number they carry in `DOCNUM`.
- **Documents.** Each control record starts a document. The document ends before the next control record or at the end of the file. Envelope: `kind: idoc`, with `EDI_DC40` as `documentStart` (CR-043). The message type is the basic type `IDOCTYP` when the extension `CIMTYP` is blank, and `<IDOCTYP>_<CIMTYP>` when it is set (Q-826).
- **Provisional positions (Q-826).** The "Data Formatting" source lists each record's fields in order with their lengths, but no source describes the flat file itself. The positions below assume a record is its fields joined in that order with no separators. They count from 1. The source does not say how a record ends or how unused characters are padded (Q-826).

| Record | Field | Start | Length | Meaning |
|---|---|---|---|---|
| control | `TABNAM` | 1 | 10 | `EDI_DC40` |
| control | `DOCNUM` | 14 | 16 | IDoc number |
| control | `RCVPOR` | 45 | 10 | receiver port |
| control | `RCVPRT` | 55 | 2 | receiver partner type |
| control | `RCVPRN` | 57 | 10 | receiver partner number |
| control | `SNDPOR` | 179 | 10 | sender port |
| control | `SNDPRT` | 189 | 2 | sender partner type |
| control | `SNDPRN` | 191 | 10 | sender partner number |
| control | `MESTYP` | 418 | 6 | logical message type |
| control | `IDOCTYP` | 424 | 8 | basic type |
| control | `CIMTYP` | 432 | 8 | extension |
| data | `TABNAM` | 1 | 10 | structure name |
| data | `DOCNUM` | 14 | 16 | IDoc number |
| data | `SEGNUM` | 30 | 6 | segment number |
| data | `SEGNAM` | 36 | 10 | segment name |
| data | `PSGNUM` | 46 | 6 | parent segment number |
| data | `HLEVEL` | 52 | 2 | hierarchy level |
| data | `SDATA` | 56 | 1000 | segment data area |

- **Lengths.** The control record is 464 characters. The other control fields keep their source positions and are written blank: `MANDT` 11, `DOCREL` 30, `STATUS` 34, `DOCTYP` 36, `DIRECT` 44, `RCVSAD` 67, `RCVLAD` 88, `STD` 158, `STDVRS` 159, `STDMES` 165, `MESCOD` 171, `MESFCT` 174, `OUTMOD` 177, `TEST` 178, `SNDSAD` 201, `SNDLAD` 222, `REFINT` 292, `REFGRP` 306, `REFMES` 320, `ARCKEY` 334, `CREDAT` 404, `CRETIM` 412, `RCVPFC` 440, `SNDPFC` 442, `SERIAL` 444 (20) and `EXPRSS` 464 (1). The data record has a 55-character header: `MANDT` at 11 and the empty `DTINT2` at 54 complete it. Its segment data area holds at most 1000 characters.
- **Segments.** The grammar describes data segments as fixed-width records. Each record id is the value of `SEGNAM`. A field's `start` counts from the first character of `SDATA`, which is position 1.
- **Envelope data.** The engine resolves partners from `SNDPRN` with `SNDPRT` and from `RCVPRN` with `RCVPRT`. The envelope profile sets the sender and receiver partner number, partner type and port, and `MESTYP`, `IDOCTYP` and `CIMTYP`.
- **Writer.** The writer writes `TABNAM` and takes `DOCNUM` from the counter `ctl:idoc:document:<partnerId>` (Q-742). It numbers data records in order in `SEGNUM`. It fills `PSGNUM` and `HLEVEL` from the tree and repeats `DOCNUM` in each data record. On read, `DOCNUM` is not checked for duplicates; the file dedupe of REQ-CH-003 applies. No acknowledgements.
- **Detection.** `auto` takes `EDI_DC40` at offset 0 as IDoc (section 8 stage 2).

Sources (SAP Help Portal): "Data Formatting", https://help.sap.com/doc/saphelp_scm700_ehp02/7.0.2/en-US/82/cecb53ad377114e10000000a174cb4/content.htm (field order, formats and lengths of `EDI_DC40` and `EDI_DD40`; one control record and its data records per IDoc, joined by `DOCNUM`); "Fields of the IDoc Control Record", https://help.sap.com/saphelp_aii710/helpdata/en/13/95244269625633e10000000a155106/content.htm (`TABNAM` constant `EDI_DC40`; partner, port and type fields).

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
