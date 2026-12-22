# WP-524: Counters and state readable by every role
Phase: P5 · Packages: apps/api (counters read scope), apps/web (navigation, counters route gating and tests) · Depends on: WP-523, WP-505
Requirements: REQ-CNT-002, REQ-WEB-004, REQ-SEC-003 (role matrix); section 14 screens table (Counters and state, as amended 2026-12-22), section 15 role matrix; Q-225 (decided 2026-12-22)

## Goal
Every role can see counter values; only Admins can reset one. Q-225 found that WP-509/WP-523 AC10 wanted Operators and Viewers to see Counters and state read-only, while section 14 gave the screen a minimum role of Developer and the API let only Developers and Admins read counters. The spec owner decided that everyone sees the screen read-only. Section 14 now gives it a minimum role of Viewer (reset: Admin). This package brings the API, navigation and route gating in line.

## Inputs
- Q-225 and its decision; section 14 (amended row) and section 15 ("View dashboards, lists, traces, metadata": every role; "Reset counters": Admin only).
- WP-523 (PR #106): `apps/web/src/components/config/counters-screen.tsx`, `apps/web/src/app/t/[tenant]/config/counters/page.tsx`, the `SPEC-Q-225` markers.
- WP-505: the counters source (`apps/api/src/sources/counters.ts`) and wherever the API checks the role for the `counters` query and the `resetCounter` mutation.
- WP-506: `apps/web/src/lib/nav.ts` (`minRole` for Counters and state) and the shell e2e that expects a Viewer to be refused there.

## Deliverables
- API: the `counters` query is allowed for every member role of the tenant. `resetCounter` stays Admin only. If the role is fixed in a frozen contract (`apps/api/schema.graphql` directives), write a change request and stop.
- Web: Counters and state shows in navigation for every role (`minRole: 'VIEWER'`), and the route lets every role in. The reset control shows for Admins only, as WP-523 built it. Remove the `SPEC-Q-225` markers or point them at the decision.
- Update the shell e2e that expected a Viewer to be refused on Counters.

## Acceptance criteria
- [ ] AC1 A Viewer and an Operator can query `counters` through the API; `resetCounter` is refused for every role below Admin with the existing authorization error (REQ-CNT-002, section 15).
- [ ] AC2 A Viewer and an Operator see Counters and state in navigation, open it, and see the values with no reset control; an Admin sees the reset control (REQ-WEB-004).
- [ ] AC3 The counters screen passes axe in light and dark themes for a Viewer (REQ-WEB-007).
- [ ] AC4 No `SPEC-Q-225` marker remains without pointing at the decision.

## Test plan
- API tests per role for `counters` and `resetCounter`; component tests per role; e2e for a Viewer opening the screen.
- Test names carry ids, for example `REQ-CNT-002 Q-225 a viewer reads counters`.

## Out of scope
- A key-value state store view (no query exists; WP-523 follow-up).
- Any change to who may reset a counter.

## Size
About 150 to 300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
