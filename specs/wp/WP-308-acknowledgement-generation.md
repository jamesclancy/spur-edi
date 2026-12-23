# WP-308: Acknowledgement generation: 997, 999, TA1, CONTRL
Phase: P3 · Packages: packages/engine (acks) · Depends on: WP-306, WP-303, WP-110
Requirements: REQ-ACK-001, REQ-ACK-002, REQ-ENG-020..027, REQ-ENG-060..064; section 8 stage 2 ("If the partner's profile asks for it, an acknowledgement is produced"); section 12 "Acknowledgements"; Q-175, Q-214, Q-258

## Goal
The engine, not tenant scripts, generates acknowledgements from parse validation results (REQ-ACK-001). After the parse step, the sending partner's acknowledgement settings decide which acknowledgement to send (X12 997 or 999 per functional group, optional TA1 per interchange, EDIFACT CONTRL at interchange or message level), when (always, on error only, never) and which outbound leg delivers it (REQ-ACK-002). The content says accepted, accepted with errors or rejected, with error locations from the WP-110 issues. The acknowledgement is an outbound document handed to the envelope step (WP-306) with fresh control numbers, so it is delivered like any other file.

## Inputs
- Section 12 REQ-ACK-001, REQ-ACK-002; section 8 stage 2.
- `@spur/domain` partner attributes `acknowledgement` (`acknowledgementSettingsSchema`: kind, when, delivering leg).
- WP-303 parse results: per interchange, group and document issues with locations; control numbers of the inbound envelope.
- WP-110 issue model; WP-306 envelope step and leg selection.
- ADR-012: Spur ships X12 envelope grammars only; the D.96A pack has no CONTRL grammar. Q-258 asks where the 997, 999 and CONTRL definitions come from. Conservative reading until it is answered: the engine uses the tenant's published grammar for the acknowledgement's message type from the snapshot; when none exists, no acknowledgement is produced and the inbound file gets a warning event naming the missing grammar.
- Q-175 (X12 envelope records and issue paths), Q-214 (ST01 handling until CR-028).

## Deliverables
- `src/acks/generate.ts`: builds acknowledgement trees from parse results:
  - 997 and 999: one per functional group, group and transaction-set level status (accepted, accepted with errors, rejected) with segment and element error locations;
  - TA1: one per interchange when settings ask for it, with the interchange's acceptance status;
  - CONTRL: interchange level or message level per settings, with the status and the location of each error;
  - the tree's shape follows the acknowledgement grammar found per Q-258; a grammar whose structure cannot carry the needed records is `GRAMMAR_INVALID`.
- Wiring in the process job: after parse, decide per settings (`always`, `on error`, `never`) and hand the acknowledgement documents to the envelope step with the configured leg (default: the reply leg); the acknowledgement's outbound file records the inbound file as parent.

## Acceptance criteria
- [ ] AC1 A valid X12 interchange from a partner set to 997 `always` produces one 997 per functional group with accepted status, delivered through the configured leg (REQ-ACK-001, REQ-ACK-002).
- [ ] AC2 An interchange with one invalid transaction set produces a 999 with that set rejected and the error's segment position and element, and the others accepted (REQ-ACK-001).
- [ ] AC3 Settings `on error` produce no acknowledgement for a clean file and one for a file with errors; `never` produces none (REQ-ACK-002).
- [ ] AC4 An EDIFACT interchange from a partner set to CONTRL message level produces a CONTRL naming each message's status and error locations; interchange level produces one status for the interchange (REQ-ACK-001).
- [ ] AC5 A TA1 is produced per interchange only when requested (REQ-ACK-001).
- [ ] AC6 With no acknowledgement grammar in the snapshot, no acknowledgement is produced and the inbound file carries a warning event naming the message type (Q-258 conservative reading).
- [ ] AC7 Re-running the process job produces no second acknowledgement (REQ-ENG-004).

## Test plan
- Unit tests in `packages/engine/test/acks/` with acknowledgement grammars written for the tests from the invented-set convention (Q-007) for X12 and from the UNECE syntax for CONTRL, and inbound fixtures with known errors.

## Out of scope
- Matching inbound acknowledgements and the overdue sweep (WP-308b). AS2 MDNs (REQ-ACK-005; WP-307 records them).

## Size
About 1,300 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
