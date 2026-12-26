# WP-703: TRADACOMS in the engine: partner resolution, envelope profiles and control numbers
Phase: P7 · Packages: packages/domain (`config/envelope.ts` TRADACOMS profile schema), packages/engine (`parse/partners.ts`, `parse/envelope.ts`, `envelope/write.ts`, `envelope/step.ts`, `flush/stage.ts`), packages/graphql (envelope profile validation message only), apps/web (schema-driven profile form fields only, if the form needs labels) · Depends on: WP-702, WP-701, WP-306, WP-306b, WP-306f, WP-303b, WP-502
Requirements: section 12 (REQ-ENV-003, REQ-ENV-004, REQ-ENV-005, partner resolution); section 8 stages 2 and 4; REQ-ENG-040..047; CR-043 point 4; Q-741

## Goal
TRADACOMS files flow end to end. On the way in, partners are resolved from the STX sender and
receiver codes, each MHD..MTR message becomes a document artifact, and inbound transmission references
are checked as control-number items (REQ-ENV-004) under `standard: 'tradacoms'`. On the way out, a
TRADACOMS envelope profile (tenant default, editype default, partner override, REQ-ENV-005) supplies the
STX fields; transmission references come from a counter (REQ-ENV-003), and MHD message references
run 1..n within each transmission (Q-825); merge policies
`none`, `per-run` and `window` wrap documents into one transmission, with BAT..EOB when the profile asks
for it.

## Inputs
- The decided Q-741; WP-702's codec; the EDIFACT and X12 paths of the parse, envelope and flush stages as the pattern; `envelopeProfileSettingsSchema` in `packages/domain`.

## Deliverables
1. `tradacomsProfileSchema` in `packages/domain` with the Q-741 point 3 fields; profile inheritance as for EDIFACT and X12.
2. Parse: partner resolution and inbound control numbers for TRADACOMS; documents carry message type and reference.
3. Envelope and flush: TRADACOMS envelope writing for all merge policies, counter key `ctl:tradacoms:transmission:<partnerId>` with a wrap-around limit from the profile; MHD message references numbered 1..n within each transmission, with no counter (Q-825, amending Q-741 point 4).
4. Acknowledgement generation and matching skip TRADACOMS (Q-741 point 5) without error.

## Acceptance criteria
- [ ] AC1 End-to-end test on the memory stack: a TRADACOMS file with three messages for a known partner yields three documents with the resolved partners, translated by a test mapping into a TRADACOMS outbound file with a valid STX..END (section 8).
- [ ] AC2 An inbound transmission reference seen before follows the partner's duplicate policy: warn, or `DUPLICATE_CONTROL_NUMBER` (REQ-ENV-004).
- [ ] AC3 Outbound transmission references come from the named counter and wrap at the profile limit (REQ-ENV-003); MHD message references run 1..n within each outbound transmission, including merged ones (Q-825).
- [ ] AC4 `per-run` and `window` merges put several documents into one transmission with a correct END count, and BAT..EOB only when the profile asks for it (REQ-ENG-040..047).
- [ ] AC5 Profile inheritance: a partner override replaces only the fields it sets (REQ-ENV-005).
- [ ] AC6 An unknown STX sender follows the route's unknown-partner policy, as for EDIFACT (`PARTNER_UNKNOWN`).
- [ ] AC7 Saving a TRADACOMS profile with an invalid field answers a `UserError` naming the field (REQ-CON-003).

## Test plan
Engine unit tests per stage; memory-stack end-to-end tests; domain schema tests.

## Out of scope
Acknowledgements for TRADACOMS. Holdout scenarios. Console screens beyond what the schema-driven profile form shows.

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
