# WP-823: Archive and restore in the console config screens
Phase: P8 · Packages: apps/web (config list and item screens, pickers, bundle diff text) · Depends on: WP-822, WP-509, WP-515, WP-523
Requirements: REQ-WEB-014, REQ-API-012, REQ-WEB-004, REQ-WEB-005, REQ-WEB-007; CR-087; Q-964

## Goal
Every config screen of the nine kinds offers Archive (with the where-used list first) and Restore, and a
"Show archived" filter kept in the URL. Pickers never offer archived items.

## Inputs
WP-822's operations; the config screens (WP-509, WP-515, WP-523) and the palette (REQ-WEB-010).

## Deliverables
1. Archive dialog listing `usages` with links; disabled confirm while active references exist.
2. Restore action on archived items; archived badge.
3. "Show archived" toggle as a URL search parameter (REQ-WEB-005).
4. Pickers and the command palette exclude archived items.

## Acceptance criteria
- [ ] AC1 Archiving a channel used by a route shows the route in the dialog and does not allow confirming;
  archiving an unused channel removes it from the list.
- [ ] AC2 "Show archived" lists it with a badge and a Restore action; the URL keeps the filter.
- [ ] AC3 Viewers and Operators see no Archive or Restore controls (REQ-WEB-004).
- [ ] AC4 Route, rule and mapping pickers and the palette do not offer archived items.
- [ ] AC5 Playwright journey: archive and restore a mapping; axe finds no serious issue (REQ-WEB-007).

## Test plan
Component tests per screen family; one Playwright journey.

## Out of scope
API behaviour (WP-822).

## Frozen contracts
None.

## Size
About 800 to 1,000 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
