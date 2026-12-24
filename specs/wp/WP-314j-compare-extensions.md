# WP-314j: Holdout compare: unordered merges, optional ignores, XML, CSV and fixed-width
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314f
Requirements: CR-037 section 14 (as approved); `specs/holdout-format.md` "Compare rules" (the `xml`, `csv` and `fixed` rows of format 1); REQ-GRM-010; section 8 merge batches; section 9 path syntax; Q-287 points 3 and 4

> **Blocked until CR-037 is approved.** Build to CR-037 as approved. The `xml`, `csv` and `fixed` rules come from format 1, which is approved already; they are in this package because CSV and fixed-width need the `grammar` field CR-037 adds.

## Goal
The semantic compare covers every editype the format names, and can compare merged files without regard to message order and ignore values that may be absent. Today XML, CSV and fixed-width files fail with `cannot be compared semantically (editype not supported by this runner yet)` (Q-287 point 3).

## Inputs
- CR-037 section 14 (`order`, `?` on `ignore` entries, `grammar`).
- `tools/holdout-runner/src/compare/` (`compareFiles`, `edi.ts`, `ignore.ts`, the JSON compare).
- `@spur/edi-core` codecs (XML, CSV, fixed) and `@spur/grammar` loading; the bundle's grammars (keyed `<editype>/<messageType>/<version>` by WP-522) and the shared packs.
- Format 1 XML rules: attribute order, insignificant whitespace between elements and namespace prefixes ignored, namespace URIs compared.

## Deliverables
- `order: unordered`: EDI messages within each group (X12 ST to SE, EDIFACT UNH to UNT) compared as a multiset, envelope segments and counts in place; CSV and fixed records as a multiset; XML children of the root as a multiset.
- `ignore` entries ending in `?`: removed from both sides where present; presence not compared. Entries without `?` unchanged.
- XML semantic compare without a grammar, by the format 1 rules; with `grammar`, parsed with that grammar.
- CSV and fixed semantic compare with `grammar` required: the runner reads the grammar from the scenario's bundle (or a shared pack by key), parses both files with `@spur/edi-core`, and compares trees with the format's rules; a missing or unknown grammar fails the compare with `cannot be compared: grammar <key> not in the bundle`.
- Gate entries switched on (WP-314f). Symptoms name the entry and the first differing node path's kind (segment tag, record type, element name), never a value.

## Acceptance criteria
- [ ] AC1 Two merged X12 files whose transaction sets differ only in order pass with `unordered` and fail with `strict`; a set missing from one side fails both (CR-037 section 14).
- [ ] AC2 An `ignore` entry with `?` passes when the ignored segment is present on one side only, and the same entry without `?` fails.
- [ ] AC3 Two XML files that differ only in attribute order, whitespace between elements and namespace prefixes pass; a changed namespace URI or text value fails (format 1 XML rule).
- [ ] AC4 Two CSV files and two fixed-width files read with a bundle grammar pass when equal as trees and fail on one changed field; without `grammar` the compare fails with the named symptom.
- [ ] AC5 No symptom holds a field value, element text or record content.

## Test plan
- Unit tests with synthetic files written for this package from the sample grammars of WP-006, not holdout files.

## Out of scope
- Grammar-based field addresses in `ignore` for X12 and EDIFACT (`SG25/LIN[1]:C212.7140`, Q-287 point 4 proposal); entries stay positional.

## Size
About 900 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
