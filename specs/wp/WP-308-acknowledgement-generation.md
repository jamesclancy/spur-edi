# WP-308: Acknowledgement generation: 997, 999, TA1, CONTRL
Phase: P3 · Packages: packages/engine (acks), packages/grammar-packs (CONTRL grammar) · Depends on: WP-306, WP-303, WP-110
Requirements: REQ-ACK-001, REQ-ACK-002, REQ-ENG-020..027, REQ-ENG-060..064; section 8 stage 2 ("If the partner's profile asks for it, an acknowledgement is produced"); section 12 "Acknowledgements"; Q-175, Q-214, Q-258

## Goal
The engine, not tenant scripts, generates acknowledgements from parse validation results (REQ-ACK-001). After the parse step, the sending partner's acknowledgement settings decide which acknowledgement to send (X12 997 or 999 per functional group, optional TA1 per interchange, EDIFACT CONTRL at interchange or message level), when (always, on error only, never) and which outbound leg delivers it (REQ-ACK-002). The content says accepted, accepted with errors or rejected, with error locations from the WP-110 issues. The acknowledgement is an outbound document handed to the envelope step (WP-306) with fresh control numbers, so it is delivered like any other file.

## Inputs
- Section 12 REQ-ACK-001, REQ-ACK-002; section 8 stage 2.
- `@spur/domain` partner attributes `acknowledgement` (`acknowledgementSettingsSchema`: kind, when, delivering leg).
- WP-303 parse results: per interchange, group and document issues with locations; control numbers of the inbound envelope.
- WP-110 issue model; WP-306 envelope step and leg selection.
- Q-258 (decided 2026-12-23):
  - 997 and 999 come from tenant grammars, which are customer-supplied under ADR-012. With no tenant 997 or 999 grammar in the snapshot, no X12 acknowledgement is produced and the inbound file gets a warning event naming the missing message type.
  - CONTRL comes from a grammar added to `packages/grammar-packs` by this package.
- Source for the CONTRL grammar: the UNECE UN/EDIFACT syntax and service-message documents (the CONTRL message structure and its service segments UCI, UCM, UCS, UCD, UCF), an allowed source under AGENTS.md. No third-party translator material.
- Q-175 (X12 envelope records and issue paths), Q-214 (ST01 handling until CR-028).

## Deliverables
- `packages/grammar-packs`: a CONTRL grammar (syntax version 3 and 4 service segments as the UNECE documents define them), with names and descriptions, in the pack layout and manifest the D.96A pack uses. It validates against the grammar schema, and its source document and version are recorded in the manifest. Shared packs load it like any other.
- `src/acks/generate.ts`: builds acknowledgement trees from parse results:
  - 997 and 999: one per functional group, group and transaction-set level status (accepted, accepted with errors, rejected) with segment and element error locations;
  - TA1: one per interchange when settings ask for it, with the interchange's acceptance status;
  - CONTRL: interchange level or message level per settings, with the status and the location of each error;
  - the tree's shape follows the acknowledgement grammar: the tenant's 997 or 999 grammar, or the pack's CONTRL grammar (or a tenant overlay of it). A grammar whose structure cannot carry the needed records is `GRAMMAR_INVALID`.
- Wiring in the process job: after parse, decide per settings (`always`, `on error`, `never`) and hand the acknowledgement documents to the envelope step with the configured leg (default: the reply leg); the acknowledgement's outbound file records the inbound file as parent.

## Acceptance criteria
- [ ] AC1 A valid X12 interchange from a partner set to 997 `always` produces one 997 per functional group with accepted status, delivered through the configured leg (REQ-ACK-001, REQ-ACK-002).
- [ ] AC2 An interchange with one invalid transaction set produces a 999 with that set rejected and the error's segment position and element, and the others accepted (REQ-ACK-001).
- [ ] AC3 Settings `on error` produce no acknowledgement for a clean file and one for a file with errors; `never` produces none (REQ-ACK-002).
- [ ] AC4 An EDIFACT interchange from a partner set to CONTRL message level produces a CONTRL naming each message's status and error locations; interchange level produces one status for the interchange (REQ-ACK-001).
- [ ] AC5 A TA1 is produced per interchange only when requested (REQ-ACK-001).
- [ ] AC6 With no tenant 997 or 999 grammar in the snapshot, no X12 acknowledgement is produced and the inbound file carries a warning event naming the message type (Q-258).
- [ ] AC7 The CONTRL grammar in `packages/grammar-packs` validates against the grammar schema, carries names and descriptions, and round-trips a CONTRL built by AC4 through the EDIFACT codec (Q-258).
- [ ] AC8 Re-running the process job produces no second acknowledgement (REQ-ENG-004).

## Test plan
- Unit tests in `packages/engine/test/acks/` with 997 and 999 grammars written for the tests under the invented-set convention (Q-007), the pack's CONTRL grammar, and inbound fixtures with known errors.

## Out of scope
- Matching inbound acknowledgements and the overdue sweep (WP-308b). AS2 MDNs (REQ-ACK-005; WP-307 records them).

## Size
About 1,300 lines with tests for the engine part. If the CONTRL grammar with its tests pushes the total past 1,500, move it into WP-308a (`packages/grammar-packs` only, AC7), built first.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
