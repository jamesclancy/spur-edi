# WP-706: The `template` editype: render trees through a text template
Phase: P7 · Packages: packages/edi-core (new `src/codecs/template/`), packages/grammar (template parse check at grammar validation), packages/engine (refuse `template` on inbound paths), packages/grammar-packs (sample and golden cases) · Depends on: WP-701, WP-102, WP-110, WP-305
Requirements: section 2 ("text templates", v1.1); section 9 (paths); REQ-GRM-004, REQ-GRM-009, REQ-GRM-010, REQ-GRM-013; CR-043; Q-744; Q-790

## Goal
Grammars with `editype: template` render a mapping's output tree as text through the template in
`syntax.template`, using the logic-less syntax of the decided Q-744: path insertion, `each`, `if` and an
escape for a literal `{{`. No code runs and no dependency is added. `template` is write only: its codec
has a `write` and a `tokenize` that refuses, inbound legs and `parseSample` refuse it with
`CONFIG_INVALID`, and a template that does not parse fails grammar validation with `GRAMMAR_INVALID`
at its line and column.

## Inputs
- The decided Q-744; the path engine of WP-101 (`packages/edi-core/src/path`); the grammar loader and its validation (`packages/grammar/src/validate.ts`).
- The decided Q-790 points 2 and 3: the schema requires `syntax.template` only in base grammars and caps it at 65,536 characters; WP-706 also checks the resolved grammar and the encoded byte length.

## Deliverables
1. A template parser and renderer in `packages/edi-core` with the Q-744 point 2 syntax, compiled once per grammar checksum and cached like the structure automaton (REQ-GRM-003).
2. `templateCodec` with `write`; `tokenize` throws `CONFIG_INVALID`.
3. Grammar validation calls the template parser; errors carry line and column.
4. Engine: an inbound leg or `parseSample` with editype `template` is refused with `CONFIG_INVALID`.

## Acceptance criteria
- [ ] AC1 Rendering golden cases: a nested `each` over groups, `if` on present and absent fields, composite and repeated field addresses (section 9 paths), a literal `{{`, and an empty path all render as the committed expected text.
- [ ] AC2 A template with an unclosed `each` fails grammar validation with `GRAMMAR_INVALID` naming line and column.
- [ ] AC3 A value with a character outside `syntax.charset` is a `FIELD_INVALID` error on write (REQ-GRM-009).
- [ ] AC4 An inbound leg with editype `template` and `parseSample` on a template grammar answer `CONFIG_INVALID`.
- [ ] AC5 A template of 64 KiB rendering 10,000 repeated nodes completes in under 1 second in the unit lane (performance guard).
- [ ] AC7 An overlay chain of `editype: template` whose resolved grammar has no `syntax.template` fails grammar validation with `GRAMMAR_INVALID` (Q-790 point 2).
- [ ] AC8 A template of at most 65,536 characters whose encoded text exceeds 65,536 bytes fails grammar validation with `GRAMMAR_INVALID`; one of exactly 65,536 bytes passes (Q-790 point 3).
- [ ] AC6 Generated types for a template grammar make a wrong output path fail type-check (REQ-GRM-013).

## Test plan
Unit and golden tests in `packages/edi-core`; grammar validation tests; engine unit tests.

## Out of scope
Reading text with a template. Escaping for HTML or other target languages. Any template language beyond Q-744 point 2.

## Size
About 700 to 1,000 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
