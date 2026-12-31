# WP-1005: Landing page accuracy review, G9 checklist and report
Phase: P10 · Packages: docs/landing (corrections only), docs/runbooks (g9-verification.md), specs/gates (G9 report template) · Depends on: WP-1001, WP-1002, WP-1003, WP-1004, WP-911
Requirements: section 17 Gate G9 (items 1 to 6); REQ-WEB-018 to REQ-WEB-021; Q-1092; Q-1095; ADR-012; WP-911 as the pattern

## Goal
Every statement on the landing page has been checked against the code, tests and guide, not only the
claims register, with contradictions fixed; the screenshots have been regenerated from main and
checked against the current console; and a G9 report template maps each gate item to its evidence, so
the spec owner can close G9.

## Inputs
Section 17 Gate G9; WP-1001 to WP-1004 and their tests; `specs/gates/G8-report.md` (from WP-911) as
the pattern.

## Deliverables
1. A review table in the PR description and the G9 report template: each landing sentence or table
   cell, its claims register entry, and the test or code path checked; contradictions fixed here, or,
   if the code is wrong, raised as a question.
2. A rerun of `pnpm landing:shots` on main at review time. Any changed image or clip is committed
   through the script with its manifest. Each shot is checked against the screen it claims to show, and
   each clip against its caption and text alternative.
3. `docs/runbooks/g9-verification.md`: how a reviewer checks the served page signed out on a clean
   local stack in both themes, by keyboard only and with reduced motion, and what to record. It also
   covers playing each clip in current Chrome, Firefox and Safari.
4. `specs/gates/G9-report.md` as a template: one line per G9 item, the tests or runbook steps that
   prove it, and empty result fields.

## Acceptance criteria
- [ ] AC1 Every G9 item maps to named tests or runbook steps in the report template (section 17).
- [ ] AC2 No unbacked claim: every landing sentence and table cell appears in the review table with
  its evidence; no known contradiction is left unfixed or unrecorded; no release wording (Q-1092).
- [ ] AC3 Build and link check: `pnpm docs:build`, `pnpm landing:build` and the web build pass on
  the reviewed commit; the link check against `dist/index.json` passes.
- [ ] AC4 Accessibility: the WP-1001 and WP-1004 axe and keyboard checks pass on the reviewed
  commit, and the runbook adds a manual keyboard and screen-reader pass with its result recorded.
- [ ] AC5 No third party, size budget, screenshots and clips: the WP-1004 request, cookie and
  byte-budget tests pass, the clip budget included. The manifest check for shots and clips passes after
  the rerun of deliverable 2. If the clip budget is still unconfirmed, the report says so (Q-1162).
- [ ] AC6 Invented data: the clean-room scan (WP-911) and the WP-1003 invented-data scan pass over
  `docs/landing` (ADR-012, Q-1095).

## Test plan
Documentation review; the existing tests; the runbook.

## Out of scope
New landing content; signing off G9 (the spec owner).

## Frozen contracts
None.

## Size
About 300 to 600 changed lines, not counting regenerated images and clips.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
