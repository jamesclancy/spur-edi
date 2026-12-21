# WP-103: Charset and decimal utilities
Phase: P1 · Packages: packages/edi-core, tools/repo-checks · Depends on: WP-001, WP-101
Requirements: REQ-GRM-009, REQ-GRM-010 (number formatting per field type and decimal mark), REQ-CON-005; section 9 field types (`N` integer with implied decimals, `R` decimal) and `syntax.decimalMark`, `syntax.charset`

## Goal
Every codec decodes and encodes bytes through one charset module and converts EDI numbers through one decimal module. Charsets cover EDIFACT UNOA to UNOY, X12 basic and extended, the XML prolog encoding, UTF-8 by default and byte order marks; a character the target charset cannot carry is a `FIELD_INVALID` error on write (REQ-GRM-009). Numbers stay strings in the tree and convert to `Decimal` only through typed helpers, so no native float arithmetic touches an EDI value (REQ-CON-005).

## Inputs
- Section 9 (field types, `decimalMark`, `charset`; the section 9 example maps `UNOC` to ISO-8859-1), REQ-GRM-009, REQ-GRM-010, REQ-CON-005.
- ADR-011 (accepted): `iconv-lite` and `decimal.js` are the chosen libraries for EDI codecs, subject to the section 17 license gate.
- Q-013 (decided): REQ-CON-005 gets a type-aware check that bans arithmetic on branded EDI value types, mechanism decided by G1 before codecs land. Q-033 (decided): this work package builds it, as a TypeScript compiler-API script under `tools/repo-checks`.
- UNECE public documentation of the UN/EDIFACT syntax identifiers (allowed source) for the UNOA to UNOY repertoires.
- WP-101 creates `packages/edi-core`; this package adds modules to it.

## Deliverables
- `src/charset/`: a table from EDIFACT syntax identifier (UNOA, UNOB, UNOC, UNOD, UNOE, UNOF, UNOG, UNOH, UNOI, UNOJ, UNOK, UNOW, UNOX, UNOY) to an encoding, with explicit repertoire checks for the restricted sets (UNOA, UNOB); X12 basic and extended character set checks; `decode(bytes, charset)` and `encode(text, charset)` built on `iconv-lite`; BOM detection and removal for UTF-8 and UTF-16 (LE and BE); XML prolog `encoding` detection; UTF-8 when no charset is given. Encoding a character outside the charset returns a `FIELD_INVALID` issue with the character position instead of substituting a replacement character.
- If `iconv-lite` cannot provide one of the listed charsets (for example the ISO 2022 based UNOX), the builder raises a question instead of adding another dependency.
- `src/decimal/`: helpers on `decimal.js`: parse `N` with implied decimals (`decimals` from the grammar field), parse `R` with the grammar's decimal mark and an optional sign, format a `Decimal` back for `N` and `R` (decimal mark, decimals, minimum length with leading zeros where `min` asks for it), and reject values that are not numbers with `FIELD_INVALID`.
- Branded types for EDI numeric values and the REQ-CON-005 check, per Q-033's decision: a TypeScript compiler-API script in `tools/repo-checks` (already part of `pnpm verify`) that reports any arithmetic operator (`+`, `-`, `*`, `/`, `%`, `**` and compound assignments) with a branded EDI value operand in `packages/edi-core` and `packages/engine`. It uses the `typescript` package already in the workspace; no new dependency.

## Acceptance criteria
- [ ] AC1 For each listed charset, a string covering its repertoire round-trips `encode` then `decode` unchanged; a table-driven test lists every syntax identifier from UNOA to UNOY and the X12 basic and extended sets (REQ-GRM-009, section 18 minimum "All REQ-GRM-009 charsets round trip").
- [ ] AC2 Encoding a lower-case letter in UNOA, and a non-Latin character in UNOC, yields a `FIELD_INVALID` issue with its position (REQ-GRM-009).
- [ ] AC3 UTF-8 and UTF-16 BOMs are detected and stripped on decode; input without a BOM or charset decodes as UTF-8 (REQ-GRM-009).
- [ ] AC4 `<?xml version="1.0" encoding="ISO-8859-1"?>` selects ISO-8859-1; a prolog without `encoding` selects UTF-8 (REQ-GRM-009).
- [ ] AC5 `N` with `decimals: 2` reads `12345` as `123.45` and formats `123.45` back to `12345`; `R` with decimal mark `,` reads `1234,5` and formats with `,`; non-numeric input fails with `FIELD_INVALID`; `0.1 + 0.2` style values keep exact decimal results (REQ-GRM-010, REQ-CON-005).
- [ ] AC6 The REQ-CON-005 check (per Q-033) fails on a fixture that applies `+` to a branded EDI value and passes on the same code written with `Decimal` methods.
- [ ] AC7 No I/O imports; 90% lines and branches (REQ-CON-002, section 17).

## Test plan
- Table-driven unit tests per charset and per number format; fast-check properties: any `Decimal` with at most `decimals` places round-trips through format and parse for `N` and `R`.
- A lint fixture for the REQ-CON-005 check, excluded from the build.

## Out of scope
- Tokenizing or writing any editype (WP-104 to WP-109). Reading `UNB` syntax identifiers or XML prologs out of a file is the codec's job; this package provides the lookup.
- Date and time `format` handling (WP-110, Q-034).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
