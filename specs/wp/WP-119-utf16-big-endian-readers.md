# WP-119: Big-endian plain UTF-16 in the CSV and XML readers (Q-210)
Phase: P1 · Packages: packages/edi-core (codecs/csv, codecs/xml), packages/test-fixtures · Depends on: WP-104, WP-107
Requirements: REQ-GRM-009, REQ-GRM-005; RFC 2781 section 4.3; Q-210 (decided)

## Goal
Plain `UTF-16` input with no byte order mark is read the same way by every reader. The fixed-width
reader already reads it as big-endian (`SPEC-Q-210` in `packages/edi-core/src/codecs/fixed/lines.ts`).
The CSV and XML readers still let iconv-lite guess the order from the bytes. The spec owner decided
on 2026-12-23 that every reader uses big-endian for plain `UTF-16` without a BOM, as RFC 2781 says.

## Inputs
- Q-210 and its decision.
- The fixed-width reader's handling in `packages/edi-core/src/codecs/fixed/lines.ts`, the model to follow.
- The CSV codec (WP-104) and the streaming XML codec (WP-107) in `packages/edi-core/src/codecs/`.

## Deliverables
- The CSV and XML readers decode plain `UTF-16` without a BOM as big-endian, with one order for the whole input, never a per-chunk or per-line guess. Streaming chunk boundaries must not change the order.
- A BOM in either order still decides the order, and is not part of the content.
- `UTF-16LE` and `UTF-16BE` behave as before.
- Share one helper for "pick the UTF-16 order" across the three readers if that reduces code; the fixed-width reader's behaviour must not change.
- The `SPEC-Q-210` marker points at the decision.

## Acceptance criteria
- [ ] AC1 CSV: a BOM-less plain `UTF-16` big-endian file parses; the same text as little-endian without a BOM gives parse errors and is never decoded as little-endian (REQ-GRM-009, Q-210).
- [ ] AC2 XML: the same as AC1 for the XML reader, including a document whose first characters would make iconv-lite guess little-endian (REQ-GRM-009, Q-210).
- [ ] AC3 For both readers, a BOM in either order decides the order, and `UTF-16LE` and `UTF-16BE` grammars read their files with or without a BOM, as before (REQ-GRM-009).
- [ ] AC4 The XML reader gives the same tree whatever the stream chunk size, including chunks that split a UTF-16 code unit or a surrogate pair (REQ-GRM-005).
- [ ] AC5 The fixed-width reader's existing Q-210 tests still pass unchanged.

## Out of scope
- Changing the writers: they keep writing a BOM before UTF-16 output.

## Size
About 200 to 400 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
