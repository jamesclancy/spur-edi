# WP-117: EDIFACT lighter envelope details
Phase: P1 · Packages: packages/edi-core (EDIFACT codec), packages/test-fixtures · Depends on: WP-108, WP-116
Requirements: REQ-GRM-005 (as amended by Q-191), REQ-GRM-004, REQ-GRM-007, REQ-PRT-001; section 8 parse stage; Q-198 (decided: lighter details follow-up)

## Goal
Valid EDIFACT files that pack many tiny interchanges parse instead of being refused. Today the envelope checker keeps, per interchange, group and message, full record tokens and envelope values, about 1,200, 800 and 128 heap bytes each, charged against a budget of the input size (1 MiB minimum). A file of single-message interchanges under about 1.3 KB each therefore stops past 1 MiB with the "more interchanges, groups and messages than its size allows" error. After this package the checker keeps compact details: counts, references, byte ranges and the REQ-PRT-001 identifiers in compact form. The full UNB, UNG, UNE and UNZ record tokens are rebuilt on demand from the input bytes. Peak memory stays under four times the input (REQ-GRM-005), and the budget error remains only as a backstop for degenerate input.

## Inputs
- Q-198 and its decision: the budget is accepted for now; keep lighter details (counts and references only, or offsets in typed arrays) so files of many tiny interchanges parse. Schedule before WP-113 or the engine's parse stage relies on the limit.
- Section 9 REQ-GRM-005 as amended by Q-191 (the 4x bound covers tokenizing) on the `docs-question-decisions` branch (PR #56).
- `packages/edi-core/src/codecs/edifact/envelope.ts` (`EnvelopeChecker`, `ENVELOPE_COSTS`, `SPEC-Q-198`), `index.ts` (`envelopeBudget`, `EdifactTokenizeResult`), `EdifactInterchangeInfo` and `DocumentBoundary` in the codec contract (WP-102).
- WP-116 changes the same files (`edifactHeaderFrom`), so this package starts after it merges.

## Deliverables
- A compact store for envelope details in `packages/edi-core/src/codecs/edifact/`: per interchange its byte range, reference, counts, syntax identifier and version, sender and recipient ids with qualifiers, and test indicator; per group its reference, counts and parties; per message its byte range, reference and message identifier (S009). Byte offsets live in typed arrays or an equally compact layout; strings are kept only where REQ-PRT-001 or a check needs them.
- `interchanges`, `groups` and `messages` keep their public types (`EdifactInterchangeInfo`, `DocumentBoundary`) for callers: entries are built when read, and the full `header`, `trailer` and group record tokens are re-tokenized from the retained input bytes on first access. If a public type must change shape, it changes only in `packages/edi-core`; if the WP-102 codec contract in `packages/grammar/src` must change, write a question and take the reading that keeps the contract.
- New per-entry costs measured on V8 and recorded next to `ENVELOPE_COSTS`, with the measurement method in a comment. The budget rule stays (input size, 1 MiB floor) with the new costs, so the error only fires for input that is almost all envelope (for example empty interchanges). Update or remove the `SPEC-Q-198` markers to point at the decision.
- A generator in the test helpers for files of N minimal single-message interchanges.

## Acceptance criteria
- [ ] AC1 A 16 MiB file of single-message interchanges of about 200 bytes each parses with every document's byte range, reference and envelope identifiers, and no budget error (Q-198, REQ-PRT-001).
- [ ] AC2 Peak heap growth while tokenizing that file stays under three times the input size, measured in a separate process with `--expose-gc`, so with the input bytes the 4x bound of REQ-GRM-005 holds (REQ-GRM-005, Q-191).
- [ ] AC3 For every EDIFACT golden input, `interchanges`, the group information, `messages`, issues and the trees are deep-equal to the results before this package, including the `header` and `trailer` record tokens (REQ-GRM-006, REQ-GRM-007).
- [ ] AC4 A file of empty interchanges (`UNB...'UNZ+0+R'`) past the budget still stops with the one `PARSE_SYNTAX` budget error, kept past the issue limit, and envelope counts and references are still checked to the end (REQ-GRM-004, Q-198).
- [ ] AC5 Counts and references are still checked for every interchange, group and message, with segment number and byte offset in each `ENVELOPE_INVALID` issue (REQ-GRM-007, REQ-GRM-004).
- [ ] AC6 `packages/edi-core` keeps 90% lines and branches (section 17).

## Test plan
- Unit tests for the compact store and lazy record tokens; the AC3 comparison over every golden input (record the expected values before changing the code).
- A memory test in its own process for AC1 and AC2, tagged so it can run outside the fast unit suite if it is slow, but run in `pnpm verify`.
- Test names carry ids, for example `REQ-GRM-005 Q-198 many tiny interchanges parse within budget`.

## Out of scope
- The envelope scan fast path and the benchmark (WP-113), and the X12 codec.
- The engine parse stage (WP-303).
- Changing the issue cap (WP-115) or envelope settings (WP-116).

## Size
About 600 to 900 changed lines. If it will clearly pass 1,500, deliver AC1, AC3 and AC4 first, then stop and report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
