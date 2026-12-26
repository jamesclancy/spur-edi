# WP-704: SAP IDoc flat-file codec and engine envelope
Phase: P7 · Packages: packages/edi-core (new `src/codecs/idoc/`), packages/domain (`config/envelope.ts` IDoc profile schema), packages/engine (partner resolution, envelope writing for `idoc`), packages/grammar-packs (sample and golden cases) · Depends on: WP-701, Q-740 and Q-742 (answered), WP-105, WP-110, WP-112, WP-306, WP-306b
Requirements: section 2 (`idoc`, v1.1); REQ-GRM-004, REQ-GRM-005, REQ-GRM-006, REQ-GRM-010, REQ-GRM-014; section 12 (partner resolution, REQ-ENV-003, REQ-ENV-005); CR-043; Q-742
Start condition: Q-740 and Q-742 are answered and the spec owner's IDoc syntax text is in section 9. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
An `EditypeCodec` for `idoc` reads and writes IDoc flat files as the decided Q-742 and the section 9
text written for Q-740 describe: each control record starts a document, data records are fixed-width
records identified by their segment name, and the writer fills segment numbers, parent numbers and
hierarchy levels from the tree. `scanEnvelope` returns one document per IDoc. The engine resolves
partners from the control record and writes the control record from an IDoc envelope profile, with
the IDoc number from a counter. IDoc XML needs no work here (Q-742 point 1).

## Inputs
- The decided Q-740 and Q-742 and the section 9 bullet for IDoc; the fixed-width codec (`src/codecs/fixed/`) as the closest structure; WP-703's profile pattern if it has merged (not required).

## Deliverables
1. `idocCodec` registered by default: `tokenize`, `write`, `scanEnvelope`.
2. `idocProfileSchema` in `packages/domain`; partner resolution and control record writing in the engine; counter `ctl:idoc:document:<partnerId>`.
3. An invented sample IDoc type grammar (Q-740 point 3) and golden cases: one IDoc, three IDocs in one file, a data record with an unknown segment name, a nested hierarchy.

## Acceptance criteria
- [ ] AC1 Golden round trip: byte-equal output for canonical input; segment number, parent number and hierarchy level are recomputed on write and equal the input's for canonical input (REQ-GRM-006, REQ-GRM-010).
- [ ] AC2 `scanEnvelope` finds one document per control record, with the IDoc type as message type (Q-742 point 2).
- [ ] AC3 A data record whose segment name the grammar does not know follows `strictness.unknownRecord` (REQ-GRM-004).
- [ ] AC4 Partners are resolved from the control record's sender and receiver partner fields; an outbound IDoc's control record carries the profile's fields and a counter-allocated IDoc number (REQ-ENV-003, REQ-ENV-005).
- [ ] AC5 A file with three IDocs becomes three document artifacts on the memory stack.
- [ ] AC6 The property suite of WP-112 passes for the sample grammar; tokenizing a 20 MB file stays under four times its size (REQ-GRM-005).

## Test plan
Codec unit, golden and property tests; engine unit and memory-stack tests.

## Out of scope
IDoc XML (the `xml` editype). SAP connectivity (RFC, ALE ports). Any real SAP IDoc type definition (Q-740). IDoc status records.

## Size
About 1,000 to 1,400 changed lines with tests and fixtures.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
