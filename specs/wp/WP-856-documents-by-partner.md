# WP-856: Find a partner's documents by code or name
Phase: P8 · Packages: apps/web (partner picker, the Documents, Inbound, Outbound and Errors filters, the partner item page, the command palette, their tests and e2e), packages/ui (`DataTable` custom filter control), docs/guide (concepts, onboarding) · Depends on: WP-507, WP-514, WP-520, WP-521
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-WEB-010; section 14 screens table (Documents, Inbound, Outbound, Errors) and per-item paths; section 15 role matrix; REQ-SEC-015; spec owner's request of 2027-01-02 (below)

## Goal
The spec owner asked for this while making the landing page's track-document clip: the console
cannot find a partner's documents by the partner's code or name. The list screens' "Partner id"
filter takes the partner's internal id, and the partner item page does not link to the partner's
documents. After this package each list screen with a partner filter (Documents, Inbound,
Outbound, and both Errors lists) has a partner picker: the user types a code or a name, picks from
the matches, and the screen filters on the id the API already takes, kept in the URL as today
(`partnerId`). A pasted id still works. The partner item page links to Documents, Inbound and
Outbound filtered to that partner, and the command palette offers "Documents for <partner>".

## Inputs
- `packages/ui/src/data-table.tsx` (URL filters), `apps/web/src/components/url-data-table.tsx`.
- `DOCUMENT_FILTERS`, `INBOUND_FILTERS`, `OUTBOUND_FILTERS`, `ERRORS_FILTERS` (WP-507, WP-514);
  `apps/web/src/lib/artifact-filter.ts` (`partnerId` param, `listHref`).
- `PartnerItem` in `apps/web/src/components/config/partners-screen.tsx` (WP-520).
- The palette (`command-palette.tsx`, `lib/palette.ts`, `PalettePartnersQuery`; WP-507, WP-521).
- The frozen schema's `partners(filter: { search })`, which matches code or name on the server, and
  `partner(id)`. No schema change is needed: the picker searches on the server, so it is not limited
  to one loaded page of partners.

## Deliverables
1. `DataTable` filters take an optional `render` for a custom control; it gets the control id (the
   label's target), the form field name and the current value. Filters without it are unchanged.
2. `PartnerPicker` (`apps/web/src/components/partner-picker.tsx`): an ARIA combobox that searches
   `partners(filter: { search })` as the user types (debounced, at most 10 matches, shown as
   "CODE · Name"), with arrow keys, Enter, Escape and pointer selection. A hidden field carries the
   filter value: the picked partner's id; else the id of the only match or of a partner whose code
   or name equals the text; else, when nothing matches, the text as typed, so a pasted id still
   filters. Free text is never sent as an id while the search for it is still out (Apply waits for
   the answer, then applies) or when it matches several partners and none exactly (Apply is held
   back with "Pick a partner from the list"). A failed search (after one quick retry) is reported as
   a failure with a Retry, never as "no match"; while it fails only text shaped like a partner id
   (a UUID) is applied, and other text holds Apply back with the error. With a `partnerId` in the
   URL the picker shows that
   partner's code and name (from `partner(id)`), or the id with the hint "Unknown partner id".
3. A shared `partnerFilter` entry replaces `{ id: 'partnerId', label: 'Partner id' }` on Documents,
   Inbound, Outbound and both Errors lists; the label becomes "Partner" and the URL param stays
   `partnerId`, so existing links (the Errors partner groups, the go-live checklist) still work.
4. The partner item page shows "View documents", "View inbound files" and "View outbound files",
   linking to those screens with `partnerId` set and the last 30 days (`range=30d`), since the
   24-hour default would often show an empty list for one partner. Every role sees
   them, as every role opens those screens, and so does a partner-scoped member, whose own partners
   these are.
5. The command palette lists "Documents for CODE" under each partner it finds, with the same
   30-day range.
6. `docs/guide/concepts.md` and `docs/guide/onboarding.md` describe the picker and the links.

## Acceptance criteria
- [ ] AC1 Typing a partner code or a name in the Partner filter shows the matching partners from the
  server search; picking one and applying filters puts its id in the URL as `partnerId`, on
  Documents, Inbound, Outbound and Errors. Text equal to a code or name applies that partner's id
  even when Apply is pressed before the search answers; text matching several partners, none
  exactly, is not applied and asks for a pick. A failed search says so and offers a retry; while it
  fails only a partner id is applied (component tests; REQ-WEB-005).
- [ ] AC2 URL state: with `partnerId` in the URL, the picker shows the partner's code and name and the
  list query sends the id, or the id and "Unknown partner id" when it names no partner; a pasted id
  is kept as typed; clearing the text removes the param
  (component tests; REQ-WEB-005).
- [ ] AC3 The partner item page links to Documents, Inbound and Outbound filtered to the partner,
  over the last 30 days (component test).
- [ ] AC4 Role behaviour follows the existing screens: the picker and the links show for every role,
  including a Viewer and a partner-scoped member (component tests; REQ-WEB-004, REQ-SEC-015).
- [ ] AC5 The picker works by keyboard alone (arrow keys, Enter, Escape) and axe reports no serious or
  critical issue with the list open, in light and dark themes (component test and the Playwright axe
  run of Documents; REQ-WEB-007).
- [ ] AC6 The palette offers "Documents for CODE", opening Documents filtered to the partner (unit
  test; REQ-WEB-010).
- [ ] AC7 Playwright: partner page, then View documents, lands on Documents filtered to the partner;
  and on Documents, picking a partner by name filters the rows, and Back restores the unfiltered list.

## Test plan
Component tests in `apps/web/test/partner-picker.test.tsx`; the palette item in
`apps/web/test/monitoring-lib.test.ts`; a Playwright spec `apps/web/e2e/documents-by-partner.spec.ts`
against the mock API.

## Out of scope
Schema changes, partner filters on screens that have none today (Runs, Dashboard), multi-partner
selection, and changes to the screens' own time range defaults.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
