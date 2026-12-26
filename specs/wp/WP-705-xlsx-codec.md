# WP-705: Excel (`xlsx`) codec
Phase: P7 · Packages: packages/edi-core (new `src/codecs/xlsx/`, one spreadsheet library dependency), packages/grammar-packs (sample and golden cases) · Depends on: WP-701, Q-743 (answered), WP-104, WP-110, WP-112
Requirements: section 2 (`xlsx`, v1.1); REQ-GRM-004, REQ-GRM-006, REQ-GRM-009, REQ-GRM-014; CR-043; Q-743
Start condition: Q-743 is answered. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
An `EditypeCodec` for `xlsx` reads one worksheet of a workbook into records and writes a tree as a
one-sheet workbook, following the decided Q-743: rows map to records as CSV lines do (`header`,
`recordIdColumn`, columns by position), typed cells become strings by fixed rules, formulas are read
as their cached values and never evaluated, and macro-enabled workbooks are refused. The spreadsheet
library Q-743 allows is added to `packages/edi-core` only and passes the license gate.

## Inputs
- The decided Q-743; the CSV codec (`src/codecs/csv/`) for the row model; `codec.ts`; the license gate in `tools/repo-checks`.

## Deliverables
1. `xlsxCodec` registered by default: `tokenize` and `write` (no `scanEnvelope`; xlsx files are not chunked).
2. Cell conversion rules of Q-743 point 3; writer rules of Q-743 point 4.
3. Golden cases built by the writer and committed with their source trees: header row, record-id column, dates, decimals, empty cells, a second sheet selected by name, a formula cell with a cached value.

## Acceptance criteria
- [ ] AC1 Reading the committed workbooks gives the expected trees, cell by cell, per the Q-743 conversion rules.
- [ ] AC2 Write then read gives a semantically equal tree (REQ-GRM-006); byte equality is not required for xlsx.
- [ ] AC3 `syntax.sheet` selects a sheet by name and by index; a missing sheet is a `PARSE_STRUCTURE` error naming it.
- [ ] AC4 A formula cell yields its cached value; no formula is evaluated (a workbook whose formula has no cached value yields an absent field and a warning).
- [ ] AC5 A macro-enabled workbook and a file that is not a zip are refused with `PARSE_SYNTAX`.
- [ ] AC6 A workbook whose rows would pass `MAX_TREE_NODES` stops with the node-limit issue kept (REQ-GRM-004).
- [ ] AC7 The new dependency passes `pnpm license:check` and osv-scanner, and only `packages/edi-core` declares it.

## Test plan
Codec unit and golden tests; the property suite for the sample grammar (semantic equality).

## Out of scope
Several sheets in one grammar. `.xls` (binary Excel) and `.ods`. Styles, merged cells and charts. Evaluating formulas.

## Size
About 700 to 1,000 changed lines with tests; committed workbooks are fixtures.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
