# WP-808: Partner-scoped memberships in the console
Phase: P8 · Packages: apps/web (users screen scope editor, invite form scope, navigation for scoped members) · Depends on: WP-807, WP-805
Requirements: REQ-SEC-015, REQ-WEB-004, REQ-WEB-007, REQ-WEB-014; CR-090; Q-966

## Goal
Admins pick partners and partner groups for a member or an invitation. Scoped members see a console
without the config and admin areas they cannot use, and their monitoring screens show only their
partners' documents.

## Inputs
WP-807's operations; the users screen; the navigation and route protection of WP-506 and WP-520.

## Deliverables
1. Scope editor (partner and group multi-select with search) on members and in the invite form; a
   "Scoped" badge in the members list.
2. Navigation: for scoped principals, only Dashboard, Errors, Inbound, Documents, Outbound, Trace,
   Runs and their partners' pages; direct visits to hidden config paths show the not-allowed page.
3. A short note on the scope editor that scoped members cannot hold Admin or Developer.

## Acceptance criteria
- [ ] AC1 An admin sets a scope on a viewer and sees it in the list; clearing it removes the badge.
- [ ] AC2 The role picker disables Admin and Developer while a scope is set.
- [ ] AC3 A scoped viewer's navigation shows only the listed areas; visiting `/t/<slug>/config/channels`
  shows the not-allowed page and makes no forbidden query.
- [ ] AC4 Playwright journey: a scoped operator sees only their partner's documents in Documents and
  can retry one of them; axe finds no serious issue (REQ-WEB-007).

## Test plan
Component tests; one Playwright journey on the local stack.

## Out of scope
API behaviour (WP-806, WP-807).

## Frozen contracts
None.

## Size
About 600 to 800 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
