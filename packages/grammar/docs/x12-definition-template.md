# X12 definition template, version 1

Spur reads and writes the X12 envelope (ISA, GS, ST, SE, GE, IEA), but Spur ships no X12
transaction-set, segment, element or code-list definitions: ASC X12 licenses those (REQ-GRM-012,
ADR-012). Customers supply their own definitions. They describe one transaction set in the JSON
template on this page, and `importX12Definition` from `@spur/grammar` turns it into a Spur grammar
plus the code lists the template defines.

Every segment id, element, value and code in this page, in the template fixtures and in the tests
is invented and fictional. They start with `Z` so they are easy to spot. Nothing in the example
comes from an ASC X12 guide.

## What the importer produces

- A grammar document (section 9) for editype `x12`, with `grammar: 1`, `extends: null`, the
  template's `messageType` and `version`, and the template's documentation properties.
- The syntax `~` segment, `*` element, `:` component and `^` repetition separators (the X12 codec
  reads the real ones from each ISA), decimal mark `.` and strictness `error` for unknown records,
  lengths and mandatory values, `warn` for codes.
- `envelope: { kind: x12, documentStart: ST, documentEnd: SE }`.
- The structure `ISA`, a `FUNCTIONAL_GROUP` group (`GS`, a `TRANSACTION_SET` group, `GE`), then
  `IEA`. The `TRANSACTION_SET` group holds `ST`, the template's structure, then `SE`. Its
  `description` and `notes` name the template's `transactionSet` and `x12Version`; grammar version 1
  has no other place for them, so they are documentation only and nothing checks ST01 against them.
- Records `ISA`, `GS`, `ST`, the template's segments in template order, then `SE`, `GE` and `IEA`.
  The envelope records are Spur's own and equal to those of the x12 sample grammar. Their rules
  match what the X12 codec reads (Q-216): `ISA02` and `ISA04` are optional (blank values read as
  absent), `ISA06` and `ISA08` have no minimum length (the codec trims their padding), `ISA10`
  uses format `HHmm` (hour and minute in the Q-034 tokens) and `GS05` uses `HHmm[SS[dd]]`, so
  `HHMM`, `HHMMSS` and `HHMMSSDD` all validate (Q-223).
- One code list per entry of `codeLists`, sorted by code, in the code list file format
  `{ code, name, columns: ["meaning"], entries: { "<code>": { "meaning": "..." } } }`.

The output is canonical: the same template always gives the same grammar and code lists, with the
same key and list order. Keys you leave out stay out; the grammar's defaults apply.

## Top level

| Property | Required | Meaning |
| --- | --- | --- |
| `templateVersion` | yes | Always `1`. |
| `transactionSet` | yes | The ST01 value of this transaction set: three upper-case letters or digits. |
| `messageType` | yes | The grammar's message type: letters, digits, `_`, `.` or `-`, starting with a letter or digit. |
| `version` | yes | The grammar's version, an integer from 1. |
| `x12Version` | yes | `00401` or `00501`. |
| `title`, `description`, `usage`, `example`, `notes`, `seeAlso`, `deprecated` | no | Documentation for the grammar; see below. |
| `structure` | yes | The body of one transaction set, between ST and SE: a non-empty list of structure entries. |
| `segments` | yes | Segment definitions by segment id. |
| `codeLists` | no | Code lists by code (the id fields name in `codes`). |

Unknown properties are errors everywhere in the template.

## Documentation properties

The transaction set, every structure entry, segment, element and sub-element may carry these. They
are copied unchanged to the matching grammar node and never change parsing or output.

| Property | Meaning |
| --- | --- |
| `title` | Short name. |
| `description` | Markdown, at most 4,000 characters. |
| `usage` | `required`, `recommended`, `optional` or `not-used`: guide usage, separate from `req` and `min`. |
| `example` | An example value, as a string. |
| `notes` | Implementation notes. |
| `seeAlso` | A list of absolute URIs. |
| `deprecated` | `{ "reason": "..." }`. |

## Structure entries

An entry is a segment or a loop:

- `{ "segment": "<id>", "min"?, "max"? }` places a segment defined in `segments`. It becomes a
  grammar `record` node.
- `{ "loop": "<name>", "min"?, "max"?, "children": [ ... ] }` is a loop. It becomes a grammar
  `group` node with the same name and children.

Rules:

- `min` defaults to 0 and `max` to 1, as in section 9; `max` must be at least `min`, so
  `{ "min": 2 }` alone is an error. `min` is from 0, `max` from 1.
- The first child of a loop must be a segment: it identifies the loop (section 9).
- Loops nest to any depth. Loop names start with a letter, then letters, digits or `_`. They must
  be unique and must not equal a segment id, an envelope segment or `FUNCTIONAL_GROUP` or
  `TRANSACTION_SET`.
- A segment may appear in more than one place.
- Do not place envelope segments: the importer adds them.

## Segments

`segments` maps a segment id to `{ documentation..., "elements": [ ... ] }`.

- A segment id is two or three upper-case letters or digits, the X12 codec's rule.
- It must not be `ISA`, `GS`, `ST`, `SE`, `GE` or `IEA`.
- `elements` lists the elements in position order and holds at least one.
- A segment that no structure entry names is still emitted as a record.

## Elements

A simple element:

| Property | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Unique within the segment: letters, digits, `_` or `-`. Grammar paths address it by this id. |
| `type` | yes | An X12 data type; see the type mapping below. |
| `req` | no | Presence: `true` makes the element mandatory. |
| `min`, `max` | no | Length in characters; `max` must be at least `min`. |
| `format` | no | `DT` and `TM` only: a pattern of `CCYY`, `YY`, `MM`, `DD`, `HH`, `mm` (minutes), `SS` (seconds), `dd` (hundredths of a second) and literal characters, each token once. Brackets mark an optional part that is present whole or left out, and may nest: `HHmm[SS[dd]]` accepts `1253`, `125301` and `12530199` (Q-223). Limits: at most 64 characters, at most 4 optional parts, nested at most 2 deep, and every optional part holds a token (`[:]` alone is an error). |
| `codes` | no | The code of a list in `codeLists`. |
| `repeat` | no | Maximum repetitions, from 1. |

A composite element has `id`, `req`, `repeat`, documentation and `composite`, a non-empty list of
sub-elements; it has no `type`, `min`, `max`, `format` or `codes`. A sub-element has the simple
element's properties except `repeat`, and composites do not nest. Sub-element ids are unique within
their composite.

### Type mapping

| Template type | Grammar field |
| --- | --- |
| `AN` | `type: AN` |
| `ID` | `type: ID` |
| `N0` to `N9` (`Nn`) | `type: N`, `decimals: n` (an integer with n implied decimals) |
| `R` | `type: R` |
| `DT` | `type: DT` |
| `TM` | `type: TM` |
| `B` | `type: B` |

Any other type is an error. `req`, `min`, `max`, `format`, `codes`, `repeat` and composite
sub-elements carry over unchanged.

## Code lists

`codeLists` maps a code (letters, digits, `_`, `.` or `-`) to
`{ "name": "...", "entries": { "<value>": { "meaning": "..." } } }`. Every list needs a name and at
least one entry, and every entry a meaning. A field's `codes` must name a list in `codeLists`.

## Errors

An invalid template throws `SpurError` `GRAMMAR_INVALID`. `details.issues` lists every problem
found, each as `{ path, message, keyword }`, where `path` is a JSON Pointer into the template (for
example `/segments/ZDL/elements/2/type`). A pointer may name a property that is missing, such as
`/structure/0/children` on a loop without children.

| Problem | Keyword | Example message |
| --- | --- | --- |
| Wrong JSON type, missing or unknown property, value out of range, bad pattern | Zod issue code, such as `invalid_type`, `unrecognized_keys`, `too_small`, `invalid_format`, `invalid_value` | `must be one of AN, ID, Nn (n from 0 to 9), R, DT, TM or B` |
| Description over 4,000 characters | `too_big` | `must be at most 4,000 characters (REQ-GRM-015)` |
| Body segment id, structure entry or loop name collides with the envelope | `envelope` | `segment id ST is an X12 envelope segment; choose another id` |
| Segment id not two or three upper-case letters or digits | `segmentId` | `segment id "za" must be 2 or 3 upper-case letters or digits` |
| Structure entry names an undefined segment | `segmentExists` | `names segment "ZQQ", which segments does not define` |
| `codes` names an undefined list | `codeListExists` | `names code list "zz_missing", which codeLists does not define` |
| Duplicate element, sub-element or loop name | `duplicate` | `duplicate element id "ZDL01"` |
| `max` below `min` | `maxAtLeastMin` | `must be greater than or equal to min` |
| `format` on a type other than `DT` or `TM`, outside the token language, or over its limits | `format` | `applies to DT and TM elements only` |
| Element with neither `type` nor `composite` | `required` | `is required on an element without composite` |
| Composite with `type`, `min`, `max`, `format` or `codes` | `composite` | `must not be set on a composite element` |
| Entry with both or neither of `segment` and `loop`, or a segment with children | `structureNode` | `must name a segment or a loop, not both` |
| Loop without children | `required` | `is required on a loop` |
| Loop whose first child is not a segment | `firstChild` | `the first child of a loop must be a segment, because it identifies the loop` |
| Objects and arrays nested deeper than 128 levels | `maxDepth` | `must not nest objects and arrays deeper than 128 levels` |

## Complete example

An invented delivery notice, `ZZ_DEMO_DELIVERY`, with transaction set id `ZZ7`. It has a header
`ZDA`, a loop of lines `ZDL` and a summary `ZDS`. A transaction set looks like
`ST*ZZ7*0001~ZDA*DEL-1*20261221*0930~ZDL*1*G*1250~ZDS*1~SE*5*0001~`.

```json
{
  "templateVersion": 1,
  "transactionSet": "ZZ7",
  "messageType": "ZZ_DEMO_DELIVERY",
  "version": 1,
  "x12Version": "00501",
  "title": "Demo delivery notice (fictional X12 transaction set)",
  "description": "Invented transaction set for the template documentation.",
  "structure": [
    { "segment": "ZDA", "min": 1, "max": 1 },
    {
      "loop": "ZDL_LOOP",
      "title": "Demo delivery lines",
      "min": 1,
      "max": 999,
      "children": [{ "segment": "ZDL", "min": 1, "max": 1 }]
    },
    { "segment": "ZDS", "min": 1, "max": 1 }
  ],
  "segments": {
    "ZDA": {
      "title": "Demo delivery header (invented)",
      "example": "ZDA*DEL-1*20261221*0930~",
      "elements": [
        { "id": "ZDA01", "title": "Demo delivery number", "type": "AN", "req": true, "min": 1, "max": 22 },
        { "id": "ZDA02", "title": "Demo delivery date", "type": "DT", "req": true, "min": 8, "max": 8, "format": "CCYYMMDD" },
        { "id": "ZDA03", "title": "Demo delivery time", "type": "TM", "min": 4, "max": 4, "format": "HHmm" }
      ]
    },
    "ZDL": {
      "title": "Demo delivery line (invented)",
      "elements": [
        { "id": "ZDL01", "title": "Demo line number", "type": "N0", "req": true, "min": 1, "max": 6 },
        { "id": "ZDL02", "title": "Demo line kind", "type": "ID", "req": true, "min": 1, "max": 1, "codes": "zz_demo_line_kind" },
        { "id": "ZDL03", "title": "Demo line weight", "description": "Two implied decimals: 1250 is 12.50.", "type": "N2", "min": 1, "max": 9 },
        {
          "id": "ZDL04",
          "title": "Demo line reference",
          "repeat": 3,
          "composite": [
            { "id": "ZDL04-01", "title": "Demo reference kind", "type": "ID", "req": true, "min": 1, "max": 3 },
            { "id": "ZDL04-02", "title": "Demo reference", "type": "AN", "req": true, "min": 1, "max": 30 }
          ]
        }
      ]
    },
    "ZDS": {
      "title": "Demo delivery summary (invented)",
      "elements": [{ "id": "ZDS01", "title": "Demo line count", "type": "N0", "req": true, "min": 1, "max": 6 }]
    }
  },
  "codeLists": {
    "zz_demo_line_kind": {
      "name": "Demo line kind (invented)",
      "entries": { "G": { "meaning": "Demo goods" }, "S": { "meaning": "Demo service" } }
    }
  }
}
```

The import gives a grammar whose `ZDL03` field is `{ "id": "ZDL03", ..., "type": "N", "decimals": 2,
"min": 1, "max": 9 }`, whose `ZDL_LOOP` group has `ZDL` as its first child, and one code list:

```json
{
  "code": "zz_demo_line_kind",
  "name": "Demo line kind (invented)",
  "columns": ["meaning"],
  "entries": { "G": { "meaning": "Demo goods" }, "S": { "meaning": "Demo service" } }
}
```

## Out of scope

A CSV form of the template, a command-line tool, upload through the API and storing imported
grammars per tenant are later work.
