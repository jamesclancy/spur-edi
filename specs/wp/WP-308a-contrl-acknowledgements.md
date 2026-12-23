# WP-308a: CONTRL acknowledgements: the grammar and its generation
Phase: P3 · Packages: packages/grammar-packs (CONTRL grammar), packages/engine (acks) · Depends on: WP-308
Requirements: REQ-ACK-001, REQ-ACK-002; section 12 "Acknowledgements"; Q-258, Q-276

## Goal
A partner whose settings ask for CONTRL gets one, at interchange or message level. The message layout comes from the UNECE documents, as Q-258 decided. Split from WP-308 because unece.org refuses automated clients, so a person has to download the source first.

## Inputs
- TRADE/WP.4/R.1186 (CONTRL, syntax version 3) from unece.org, downloaded by the spec owner. The builder does not start without it, and does not write any part of the layout from general knowledge.
- The draft at commit `9cbd4f6` of #192 (`git fetch origin pull/192/head`): `packages/grammar-packs/edifact/CONTRL`, `packages/engine/src/acks/contrl.ts` and their tests. Compare every element with the document before keeping it.
- WP-308 `src/acks/generate.ts` and its results model.

## Deliverables
- `packages/grammar-packs/edifact/CONTRL`: the grammar for syntax version 3, with names and descriptions, in the layout of the D.96A pack. The manifest records the source document and its version.
- `src/acks/contrl.ts`: builds the CONTRL from the parse results, with the status and the location of each error. The warning event that WP-308 writes instead is removed.

## Acceptance criteria
- [ ] AC1 An EDIFACT interchange from a partner set to CONTRL message level produces a CONTRL naming each message's status and error locations; interchange level produces one status for the interchange (REQ-ACK-001).
- [ ] AC2 A message with warnings only is answered as accepted, with its errors named where the document allows it (REQ-ACK-001).
- [ ] AC3 The grammar validates against the grammar schema, carries names and descriptions, and round-trips a CONTRL built by AC1 through the EDIFACT codec (Q-258).
- [ ] AC4 The PR lists each segment and composite of the grammar with its place in R.1186 (Q-258).
- [ ] AC5 The chunk, re-run and `on error` rules of WP-308 hold for CONTRL.

## Test plan
- Unit tests in `packages/engine/test/acks/` and `packages/grammar-packs/test/`, with inbound fixtures with known errors.

## Out of scope
- The syntax version 4 CONTRL. A version 4 interchange is answered with the version 3 message until a partner needs more.
- Matching inbound CONTRL messages (WP-308b).

## Size
About 600 lines with tests, without the grammar JSON.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
