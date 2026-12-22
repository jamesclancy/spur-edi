# WP-118: X12 envelope field rules
Phase: P1 · Packages: packages/grammar (`src/import/x12/envelope-records.ts`, the format check in `src/compile.ts` and the importer's message, their tests and docs), packages/grammar-packs (`samples/x12/ZZ_DEMO_ORDER.sample.yaml`), packages/test-fixtures (including the date and time arbitrary), packages/edi-core (tests, plus the WP-110 format check `src/validate/date-format.ts`) · Depends on: WP-112, WP-114
Requirements: REQ-GRM-004, REQ-GRM-012, REQ-GRM-014, section 17 Golden and Property; Q-216 (decided 2026-12-22: option 1(a) and 2(a)), Q-034 (format tokens), Q-223 (decided 2026-12-22: option 1, before Gate G1)

## Goal
Real X12 interchanges pass field validation on their envelope headers. Today the ISA and GS records in the X12 sample grammar and in the shipped envelope records, which the WP-114 importer adds to every imported grammar, declare rules that real interchanges break: ISA02 and ISA04 are required with 10 characters but are blank in practice (the X12 codec reads blank fixed-width values as absent), ISA06 and ISA08 need 15 characters but the codec trims their padding, and ISA10 and GS05 use `HHMM`, which the Q-034 token language reads as hour and month. The WP-112 golden and property suites hide this with `SPEC-Q-216` exemptions. After this package the rules match what the codec reads, the exemptions are gone, and Gate G1 can pass without them.

## Inputs
- Q-216 and its decision; the G1 report (PR #98).
- `packages/grammar/src/import/x12/envelope-records.ts` (shipped ISA, GS, GE, IEA records) and `packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml`.
- The exemptions marked `// SPEC-Q-216` in `packages/test-fixtures/test/pipeline.ts` and `packages/edi-core/test/property/helpers.ts`, and the conformance note in `packages/edi-core/test/codec-conformance.test.ts`.
- The X12 template golden outputs in `packages/test-fixtures/x12-templates/*/expected-output.json`, which embed the envelope records.
- Section 9 field rules (`req`, `min`, `max`, `format`) and the Q-034 token language.

## Deliverables
- Envelope records corrected in both places, kept identical (one test asserts the sample's ISA and GS records equal the shipped ones):
  - ISA10 `format: HHmm`. GS05 `format: HHmm[SS[dd]]`, so it accepts `HHMM`, `HHMMSS` and `HHMMSSDD` (lengths 4, 6 and 8) as section 9 allows (Q-223).
- The Q-034 format token language extended (Q-223 option 1), in the grammar loader's format check and in the WP-110 format check alike: `dd` for hundredths of a second (00 to 99), and optional parts in brackets, which may nest and are present whole or left out. Unbalanced or empty brackets are a `GRAMMAR_INVALID` at load, and so is a format over the limits: more than 64 characters, more than 4 optional parts, nesting deeper than 2, or an optional part with no token. The loader, the X12 importer and the WP-110 check share one parser, and the WP-110 matcher's work is bounded by steps times value length (no up-front listing of forms). The syntax is documented where the tokens are (`packages/grammar/docs/x12-definition-template.md`), and the WP-112 date and time arbitrary generates both forms of each optional part.
  - ISA02 and ISA04 not required; keep `max: 10`, drop `min`.
  - ISA06 and ISA08 keep `max: 15`, drop `min` (the codec trims padding); keep them required.
  - Any other ISA or GS rule the codec's trimmed reading contradicts, found by validating every valid X12 golden input with no exemption.
- The `SPEC-Q-216` exemptions removed from the golden and property suites, so ISA and GS field issues are checked like every other record. The conformance test's `SPEC-Q-216` comment updated to cite the decided codes (Q-216 point 2).
- Template golden outputs regenerated through `pnpm golden:update`, with the PR explaining why each changed.
- A note in `packages/grammar/docs/x12-definition-template.md` if it describes the envelope rules.

## Acceptance criteria
- [ ] AC1 Every valid X12 golden input passes the WP-110 field validator with no exemption, ISA and GS included (Q-216, REQ-GRM-004).
- [ ] AC2 An interchange with blank ISA02 and ISA04, space-padded ISA06 and ISA08, ISA10 `1253` and GS05 `1253`, `125301` (6 digits) or `12530199` (8 digits) validates with no field issue; ISA10 `1299` (minute 99) and GS05 `2500`, `1299`, `1253019` (7 digits) and `125360` (second 60) report `field.badFormat` (Q-034, Q-223).
- [ ] AC3 A grammar imported from each valid X12 template carries the corrected envelope records, and the template golden outputs match (REQ-GRM-012).
- [ ] AC4 The sample grammar's ISA and GS records equal the shipped envelope records.
- [ ] AC5 The property suites run with no `SPEC-Q-216` exemption and stay green at the PR case count; no `SPEC-Q-216` marker remains except the conformance note, which cites the decision.
- [ ] AC6 `packages/grammar` and `packages/edi-core` keep their section 17 coverage.

## Test plan
- Unit tests for the corrected records (AC2, AC4); the golden and property suites without the exemption (AC1, AC5); the template golden test (AC3).
- Test names carry ids, for example `REQ-GRM-004 Q-216 blank ISA02 and ISA04 validate`.

## Out of scope
- Changing the X12 codec's trimming (Q-216 option 1(b) was not chosen).
- Adding `PARSE_SYNTAX` issues for input of another editype (Q-216 point 2 kept the current codes).
- ST01 and version handling (Q-214) and engine chunking (Q-218).

## Size
About 200 to 500 changed lines, mostly tests and regenerated golden files.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
