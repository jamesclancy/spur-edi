# WP-906: Envelope settings, control numbers, merging and acknowledgements
Phase: P9 · Packages: docs/guide (envelopes.md, acknowledgements.md), tools/docs-site (tests that produce the guide's envelope examples with the real codecs) · Depends on: WP-903, WP-306, WP-308, WP-317, WP-522b, WP-703b, WP-704, WP-714, WP-827, WP-828
Requirements: REQ-ENV-001 to REQ-ENV-005, REQ-ACK-001 to REQ-ACK-005, REQ-ENG-040..047 (envelope stage and merge batches), REQ-CNT-001, REQ-CNT-002; section 8 merge policies; ADR-012; Q-1125; P9 backlog entry 1 ("envelope settings, acknowledgements")

## Goal
An onboarding specialist can set up a partner's envelopes and acknowledgements without reading the
build spec: where envelope settings live and how they inherit, how control numbers are allocated and
checked, how merge policies combine documents into files, which acknowledgements Spur sends and
expects, and how overdue and rejected acknowledgements show up. Every envelope example in the guide is
produced by the real codecs in a test.

## Inputs
Sections 8 and 12; the generated envelope reference (WP-903); the invented X12 sample
(`ZZ_DEMO_ORDER`, Q-007) and the envelope codecs in `packages/edi-core`; partner acknowledgement
settings (WP-317); envelope override hooks (WP-714); Q-1125 (reading taken).

## Deliverables
1. `docs/guide/envelopes.md`: envelope profiles per editype with envelopes (X12, EDIFACT, TRADACOMS,
   IDoc), inheritance from tenant default to editype default to partner override (REQ-ENV-005), the
   test indicator, control number counters and their keys, limits and wrap-around (REQ-ENV-003),
   inbound duplicate control numbers and the partner policy (REQ-ENV-004), viewing and resetting
   counters (REQ-CNT-002), merge policies `none`, `per-run` and `window` with `maxDocuments` and
   `maxBytes` (section 8), and envelope override hooks for merged files (WP-714). Field detail links
   the generated reference.
2. `docs/guide/acknowledgements.md`: what Spur generates (997, 999, optional TA1, CONTRL at
   interchange or message level) and from what (REQ-ACK-001); the partner settings for which, when and
   on which leg (REQ-ACK-002); `acknowledgesOurFiles`, the deadline and the overdue sweep (REQ-ACK-004);
   matching and the resulting `ack_state`, `ACK_REJECTED` in the Errors queue (REQ-ACK-003); AS2 MDNs as
   transport receipts (REQ-ACK-005); the runbook for overdue acknowledgements.
3. Envelope examples: an X12 interchange around the invented `ZZ_DEMO_ORDER` transaction set and an
   EDIFACT interchange whose envelope segments (UNA, UNB, UNH, UNT, UNZ) wrap an invented message body,
   both with invented identifiers. A test produces each example with the real writer from a profile
   shown in the guide and compares it byte for byte with the page.

## Acceptance criteria
- [ ] AC1 Each envelope example in the guide equals the output of the real envelope writer for the
  profile shown next to it (test; REQ-ENV-001, REQ-ENV-002).
- [ ] AC2 The inheritance order, control number keys and limits match REQ-ENV-003 and REQ-ENV-005 and
  the engine code; the reviewer cites the tests that prove each statement.
- [ ] AC3 The acknowledgement page states when `ack_due_at` is set and when it is not (REQ-ACK-004),
  and that an acknowledgement that matches no rule ends `ok` without translation (REQ-ACK-003).
- [ ] AC4 No segment layout of an ASC X12 transaction set and no UNECE directory text appears;
  the guide names the generated acknowledgements only (ADR-012, Q-1095, Q-1125).
- [ ] AC5 Every envelope settings field the guide mentions links its generated reference anchor;
  `pnpm docs:build` passes its link check.

## Test plan
Vitest in `tools/docs-site` that renders the examples with `packages/edi-core` writers; docs link
check.

## Out of scope
New envelope or acknowledgement behaviour; settings tables (WP-903); EDIFACT pack generation guides
(Q-1124).

## Frozen contracts
None.

## Size
About 700 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
