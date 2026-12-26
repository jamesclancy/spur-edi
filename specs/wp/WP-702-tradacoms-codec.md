# WP-702: TRADACOMS codec: tokenizer, envelope scan and writer
Phase: P7 · Packages: packages/edi-core (new `src/codecs/tradacoms/`), packages/grammar-packs (TRADACOMS sample and golden cases), packages/test-fixtures · Depends on: WP-701, Q-740 and Q-741 (answered), WP-102, WP-103, WP-108, WP-110, WP-112
Requirements: section 2 (`tradacoms`, v1.1); REQ-GRM-004, REQ-GRM-005, REQ-GRM-006, REQ-GRM-009, REQ-GRM-010, REQ-GRM-014; CR-043; Q-741
Start condition: Q-740 and Q-741 are answered and the spec owner's TRADACOMS syntax text is in section 9. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
An `EditypeCodec` for `tradacoms` tokenizes and writes TRADACOMS transmissions as the decided Q-741
and the section 9 text written for Q-740 describe: STX..END transmissions, optional BAT..EOB batches as
functional groups, and MHD..MTR messages as documents, with the fixed separators, the release
character and the `=` tag separator. `scanEnvelope` finds transmissions, batches and message
boundaries without building trees, so the parse stage can chunk large files (REQ-ENG-008). The reader
checks MTR segment counts and the END message count and reports mismatches as `ENVELOPE_INVALID`
issues with the REQ-GRM-004 fields. Builders read only the syntax text the spec owner provides under
Q-740.

## Inputs
- The decided Q-740 and Q-741, and the section 9 bullet the spec owner adds for TRADACOMS.
- `packages/edi-core/src/codec.ts` (`EditypeCodec`, `InterchangeInfo`, `DocumentBoundary`), the EDIFACT codec as the closest structure (`src/codecs/edifact/`), `issue-log.ts`, `node-bound.ts`.
- The golden and property suite harness of WP-112.

## Deliverables
1. `tradacomsCodec` registered in the default codec registry: `tokenize`, `write`, `scanEnvelope`.
2. Reader: release character, segment tag separator, empty trailing elements, charset decoding as the grammar's `syntax.charset` names (default ISO-8859-1), issue cap and node bound like the other streaming codecs.
3. Writer: fills MTR segment counts and the END message count, escapes separators with the release character, omits trailing empty elements and components (REQ-GRM-010).
4. A sample grammar for an invented message type inside a real envelope (Q-740 point 3) and golden cases: canonical input, input with release characters, two batches, a count mismatch.

## Acceptance criteria
- [ ] AC1 Golden cases: parse then write gives byte-equal output for canonical input and a semantically equal tree for non-canonical input (REQ-GRM-006).
- [ ] AC2 `scanEnvelope` returns one interchange per STX..END, one group per BAT..EOB and one document boundary per MHD..MTR with its message type and reference, as byte ranges that `tokenize` of each range reproduces (REQ-ENG-008).
- [ ] AC3 A wrong MTR segment count or END message count gives an `ENVELOPE_INVALID` issue with record id, segment number and byte offset (REQ-GRM-004).
- [ ] AC4 A release character before a separator keeps the separator in the value; the writer escapes it again (REQ-GRM-010).
- [ ] AC5 A character outside the grammar's charset is a `FIELD_INVALID` error on write (REQ-GRM-009).
- [ ] AC6 The property suite of WP-112 (random trees through write and parse) passes for the sample grammar.
- [ ] AC7 Peak memory of tokenizing stays under four times the file size on a generated 20 MB file (REQ-GRM-005, as CR-043 point 5 extends it).
- [ ] AC8 More than 1,000 issues are capped with one summary issue (REQ-GRM-004).

## Test plan
Unit and golden tests in `packages/edi-core` and `packages/grammar-packs`; the property suite; a memory test in the benchmark lane.

## Out of scope
Envelope profiles, partner resolution and control numbers in the engine (WP-703). Any TRADACOMS message definition beyond the invented sample (Q-740). Acknowledgements (Q-741 point 5).

## Size
About 900 to 1,300 changed lines with tests and fixtures.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
