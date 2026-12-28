# WP-829: Partner go-live checklist
Phase: P8 · Packages: apps/web (partner page panel) · Depends on: WP-509, WP-514, WP-539, WP-504
Requirements: REQ-WEB-013, REQ-CH-005, REQ-CH-011; Q-968; P8 backlog entry 2

## Goal
A partner page shows a read-only go-live checklist computed from existing queries: each of the
partner's channels with a recent success (`Channel.lastSuccessAt`), an inbound test document from
the partner parsed and translated without error, at least one test document exchanged in each direction
its routes use, and no outbound leg still sending with the test indicator. Each item links to the screen that fixes it.

## Inputs
`Channel.lastSuccessAt`; `artifacts` with `test: true` and the partner
filter; route legs' `test_indicator`; translation rules for the partner.

## Deliverables
1. A checklist panel with four items, each with state (done, missing, not applicable) and a link.
2. Only queries that exist; no new API.

## Acceptance criteria
- [ ] AC1 For a partner whose channels have a recent success, with a translated test document each way and no test indicator on
  outbound legs, all items show done (REQ-WEB-013).
- [ ] AC2 Each item turns missing when its condition fails (one test per item) and links to the right
  screen.
- [ ] AC3 A partner with only inbound routes shows the outbound item as not applicable.
- [ ] AC4 Visible to every role (read-only); axe finds no serious issue (REQ-WEB-007).

## Test plan
Component tests with mocked queries; one Playwright check on the seeded demo partner.

## Out of scope
Storing a "went live" flag; notifications.

## Frozen contracts
None.

## Size
About 500 to 700 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
