# WP-523: Config code lists, counters, and partner and channel item pages
Phase: P5 · Packages: apps/web (code-lists and counters config routes, partners and channels item routes), packages/ui · Depends on: WP-515
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-CL-001, REQ-CNT-002, REQ-API-004; section 14 screens Code lists, Counters and state, per-item paths; section 15 role matrix

## Goal
The rest of WP-515, split out after its builder delivered Routes and Translations (PRs #99 and #100) and stopped at the size limit. Developers edit code lists in a grid with CSV import and export; everyone sees counters, and admins reset one with a typed confirmation. Partners and channels get their per-item pages, so trace links and palette results (WP-520, WP-521) land on the item. The criterion numbers below are WP-515's (originally WP-509's).

## Inputs
- WP-515 and everything it lists as inputs; read it first. Its Code lists, Counters and state, and per-item page deliverables are this package's deliverables.
- What WP-515 delivered in PRs #99 and #100: `apps/web/src/components/config/item-not-found.tsx` (not-found state), `apps/web/src/lib/uploads.ts` (presigned upload, reusable for the CSV import), the route and rule item pages as patterns for the partner and channel item pages, and the `happy-dom` `<select>` shim in `apps/web/test/routing-fixture.ts`.
- WP-509's partners and channels list screens and config dialog, which the item pages reuse.
- Decided: Q-073, Q-074, Q-075, Q-140, Q-147, Q-151.

## Deliverables
- Code lists `/config/code-lists` and `/config/code-lists/[id]`, as WP-515 describes: list, grid editor over `entries` with server pagination, `upsertCodeList`, CSV import (`MERGE` and `REPLACE`) through `createUpload(CODE_LIST_CSV)` and `importCodeListCsv`, CSV export built in the browser from all pages.
- Counters and state `/config/counters`, as WP-515 describes, with the Q-075 typed confirmation for an admin reset.
- Item pages `/config/partners/[id]` and `/config/channels/[id]`, in the same form as the WP-509 dialogs, editable from Developer and read-only below, with the not-found state.

## Acceptance criteria
- [ ] AC4 (code lists) Code lists can be created and edited end to end against the mock API, and the list shows the result.
- [ ] AC8 Code list CSV import in both modes calls `importCodeListCsv` with the uploaded key. CSV export downloads a file whose header is the list's columns and whose rows equal all entries (REQ-CL-001).
- [ ] AC9 Counter reset is shown only to admins, needs the typed confirmation, and calls `resetCounter` (REQ-CNT-002).
- [ ] AC10 (Code lists, Counters and state, partner and channel item pages) Operators and viewers see these read-only, with no create, edit, delete or reset controls (REQ-WEB-004).
- [ ] AC11 (same screens) Every screen and form passes axe with no serious or critical violations in light and dark themes, and every form is usable by keyboard with labelled fields and announced errors (REQ-WEB-007).
- [ ] AC12 (code lists, partners, channels) Each per-item path opens its item against the mock API: editable for Developer and above, read-only below, a not-found state for an unknown id, axe-clean in both themes. A trace node link from WP-520 to a partner and a channel lands on that item's page in e2e (REQ-WEB-004, REQ-WEB-007).

## Test plan
- Component tests per screen and per role; e2e for CSV import with the intercepted PUT, CSV export, counter reset, and the trace links to a partner and a channel.
- Test names carry ids, for example `REQ-CL-001 code list csv export holds every entry`.

## Out of scope
- Routes and Translations (WP-515, PRs #99 and #100).
- New API queries for single items; load by id from the list query as WP-515 does, and note any gap.

## Size
About 1,200 to 1,800 changed lines. If it will clearly pass 1,500, deliver Code lists first as one PR, then Counters and the item pages as a second, stacked on it.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
