# WP-843: Trace landing page, partner names on trace cards, and the received file's partners
Phase: P8 · Packages: apps/web (trace landing page and its queries, navigation, trace node cards and details, root partner derivation, persisted documents, e2e), apps/api (cross-scope test rows only) · Depends on: WP-508, WP-806, WP-842
Requirements: section 14 screens table (Trace, Inbound), REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-WEB-008, REQ-WEB-010, REQ-API-011, REQ-SEC-015, section 15 role matrix ("View dashboards, lists, traces, metadata": every role); Q-090; Q-966; Q-1047 and Q-1048 (open, provisional); spec owner request of 2026-12-30 (below)

## Goal
The left menu's **Trace** entry opens a real page: a search by business ref, control ref, filename
or artifact id, and a short list of recent inbound files, each opening its trace. Every role may use
it, and a partner-scoped member finds only what the API already lets them see. On trace node cards,
partners show by name, with the code still available. The root of a trace (the received file) shows
the partners its documents agree on, derived in the console with no data change (Q-1047,
provisional).

## Request
The spec owner, 2026-12-30, from the local demo, three small items planned as one work
package:
1. The Trace menu entry opens `/t/<tenant>/trace`, which falls into the catch-all and shows "This
   screen is not built yet" (a Q-090 leftover). Build a landing page that searches with the existing
   `artifacts` query and lists recent inbound files; Viewer and above; safe for partner-scoped
   members (WP-806).
2. Trace node cards print partner codes (`RETAILCO → SELF`) while the details panel prints
   `name (code)`. Cards should show names, keep the code available accessibly, and stay readable
   with long names.
3. The received file's partners: the root of every trace shows "– → –" even when the envelope
   matches RetailCo → Acme. Options and recommendation in Q-1047.

## What exists today (main at `d809a9db`)
- Navigation: `apps/web/src/lib/nav.ts` lists `{ title: 'Trace', path: 'trace', minRole: 'VIEWER' }`
  under a `// SPEC-Q-090` note saying the entry shows a placeholder "until WP-508 and WP-511 give it
  content". `screenForPath(['trace'])` and `screenForPath(['trace', id])` both return the Trace
  screen. The Mapping studio half of that note is done (`app/t/[tenant]/config/mappings/page.tsx`).
- Routing: only `apps/web/src/app/t/[tenant]/trace/[artifactId]/page.tsx` exists (WP-508), so the
  bare path reaches `app/t/[tenant]/[...path]/page.tsx`, which renders `ScreenPlaceholder`
  (`components/screen-placeholder.tsx`, "This screen is not built yet."). `ScreenGate` in the same
  file gives the heading and the role check other screens use (`app/t/[tenant]/inbound/page.tsx`).
- Search: `artifacts(filter: ArtifactFilter!, first, after)` in `packages/graphql/src/schema/runs.ts`
  reads the search index (REQ-API-011), newest first (`packages/search/src/cursor.ts`), chunk files
  left out; the filter has `businessRef`, `controlRef`, `filename`, `kind`, `direction` and a
  required `from`/`to`. `artifact(id)` reads the tracking store. The command palette already runs
  the three text searches over 400 days: `PaletteArtifactsQuery` in `lib/monitoring-queries.ts`,
  `artifactItems` in `lib/palette.ts`, `rangeWindow('400d', …)` from `lib/artifact-filter.ts`. The
  Inbound screen lists `{ direction: 'IN', kind: 'FILE' }` (`components/inbound-screen.tsx`).
- Scope: `packages/graphql/src/scope.ts` (WP-806) wraps the runs source for a scoped principal:
  `searchArtifacts` gets `partnerIds` in the query, `getArtifacts` returns null for an out-of-scope
  artifact (so `artifact(id)` answers null, as for another tenant's id), `childrenOf` drops
  out-of-scope children. `inPartnerScope` puts an artifact with no partner out of scope (Q-966), so
  a scoped member never sees a received file. `apps/api/test/cross-scope-paths.ts` and
  `cross-scope.test.ts` are the cross-scope harness (scoped Bob, partner P).
- Trace cards: `components/trace/node-facts.tsx` prints `p?.code ?? '–'` for both partners; it is
  rendered in `ArtifactCard` (`components/trace/lineage-graph.tsx`), a `w-64` card whose controls are
  out of the tab order (keyboard users use the List tab and the details panel).
  `components/trace/node-details.tsx` prints `${name} (${code})` as a link (`ConfigLink`).
  `TraceQuery` (`lib/trace-query.ts`) already fetches `id code name` for both partners.
- Received file partners: the parse stage resolves partners from the interchange envelope
  (`packages/engine/src/parse/partners.ts`, `plan.ts`) and writes them only on the parsed documents
  (`stage.ts`; the file's own `fields` are `{ editype, routeId }`). Translated documents and outbound
  files carry partner ids. See Q-1047 for why the engine is not changed here.
- Accessibility: `apps/web/e2e/journeys/2-a11y-audit.spec.ts` audits every section 14 screen with
  axe in both themes; its Trace row starts from `inbound` and follows an item link, because the bare
  path had no content.
- No backlog entry covered this before this plan (entry added to `specs/backlog/P8.md`).

## Design
**No GraphQL schema change, no engine or tracking change, no CR.** Everything uses existing fields.

### 1. Trace landing page (Q-1048, provisional)
- `apps/web/src/app/t/[tenant]/trace/page.tsx` renders `ScreenGate` with path `['trace']` and a
  client `TraceLanding` component (`components/trace/trace-landing.tsx`). The catch-all no longer
  receives `/trace`.
- A search form: one labelled text input ("Business ref, control ref, filename or artifact id"),
  a submit button, and the text kept in the URL as `?q=` (REQ-WEB-005), so a search can be shared and
  the back button restores it. Searches run for 2 to 200 characters (trimmed), as the palette and
  `artifact-filter.ts` allow.
- `TraceSearchQuery` in `lib/trace-query.ts`: three aliased `artifacts` searches (`businessRef`,
  `controlRef`, `filename`) over the last 400 days, `first: 20` each; when the text is a UUID, an
  `artifact(id)` lookup in the same request (a separate document if aliasing makes that awkward).
  Results are deduplicated by id, newest first, in a table: kind and direction, business ref,
  control ref, filename, partners (names, as on the cards), status, created (`Time`, REQ-WEB-008).
  Each row's first cell is a link to `/t/<tenant>/trace/<id>` with an accessible name that names the
  artifact. If any search reports `hasNextPage`, a note says "More results exist; refine the search".
  No results: "No artifact found", the same text whether the id is unknown, another tenant's or out
  of scope.
- Recent inbound files: `TraceRecentFilesQuery` with the Inbound screen's filter
  (`kind: FILE, direction: IN`) over the last 7 days, `first: 10`, newest first; each row links to its
  trace; a "See all inbound files" link opens `/t/<tenant>/inbound`. Empty state: "No inbound files
  in the last 7 days" (what a scoped member always sees, Q-966).
- The page asks for no payload field (`downloadUrl`, `tree`) and shows no Operator action, so every
  role gets the same page (section 15).
- The new operations go into the web codegen output and `apps/web/src/gql/persisted-documents.json`
  (generated, committed).
- `nav.ts`: replace the Trace half of the `SPEC-Q-090` note with a pointer to this page; the entry
  itself does not change.

### 2. Partner names on node cards
- A small `PartnerName` component (in `node-facts.tsx` or `components/trace/partner-name.tsx`):
  visible text is the partner's name, truncated with an ellipsis on one line (`truncate`, a max width
  so `From → To` fits the `w-64` card); the full `name (code)` is in a `title` for pointer users and
  in visually hidden text (`sr-only`, " (code RETAILCO)") so screen readers get the code; the
  truncation never hides the arrow or the other partner. A missing partner stays "–".
- The Partners row may wrap onto two lines (from, then `→ to`) when both names are long; it never
  overflows the card.
- The details panel keeps `name (code)` links (no change), so the code is also available to keyboard
  users there (the cards are not tabbable, WCAG note in `lineage-graph.tsx`).
- The search results and recent files tables on the landing page use the same component.

### 3. The received file's partners (Q-1047 option 1, provisional)
- `rootPartners(trace)` in `lib/trace.ts` (pure, `// SPEC-Q-1047`): when the root node has partners
  of its own, it returns them unchanged (stored data always wins). Otherwise it looks at the inbound
  documents (`kind: DOCUMENT`, `direction: IN`) in the trace the page already loaded:
  - all of them name the same `fromPartner.id` and the same `toPartner.id` (a missing side counts as
    a value) and at least one side is known: `{ kind: 'derived', from, to }`;
  - they differ: `{ kind: 'several' }`;
  - none exists, or none names a partner: `{ kind: 'none' }`.
- The root's card shows a derived pair with the names as in item 2 and a muted "(from its
  documents)" note; "Several partners" for `several`; "– → –" for `none`. The details panel shows
  the same in its From and To rows, with the note, linking each derived partner as `ConfigLink`
  does.
- The derivation reads only nodes the API returned to this member, so it cannot reveal an
  out-of-scope partner. A scoped member's trace never contains the received file (Q-966), so
  nothing changes for them. A trace cut at the node cap derives from the documents it holds.

## Deliverables
1. `app/t/[tenant]/trace/page.tsx` and `components/trace/trace-landing.tsx` (search form, results
   table, recent inbound files), with `TraceSearchQuery` and `TraceRecentFilesQuery` in
   `lib/trace-query.ts` and a pure helper that merges and deduplicates the search results
   (`lib/trace.ts` or `lib/trace-search.ts`).
2. `nav.ts` note updated; `screenForPath` unchanged.
3. `PartnerName` and the `NodeFacts` change.
4. `rootPartners` in `lib/trace.ts`, used by the root's card and by `NodeDetails`.
5. Regenerated web codegen and persisted documents.
6. Cross-scope rows: the landing page's searches (each of `businessRef`, `controlRef`, `filename`,
   and the recent files filter) and the UUID lookup, as the console sends them, added to
   `apps/api/test/cross-scope-paths.ts` or `cross-scope.test.ts` (test files only).
7. The a11y audit's Trace row opens `/trace` itself; an e2e test for the landing page.

## Acceptance criteria
- [ ] AC1 Section 14 Trace, Q-090: `/t/<tenant>/trace` shows the Trace heading, the search form and
  the recent inbound files, not the placeholder; the left menu's Trace entry opens it (component
  test and e2e).
- [ ] AC2 REQ-WEB-010 search: with the mock source, searching a business ref, a control ref and a
  filename each lists the matching artifacts, deduplicated, newest first, each linking to
  `/t/<tenant>/trace/<id>`; a UUID of an existing artifact lists that artifact; an unknown UUID shows
  "No artifact found"; when a search has more than 20 matches, the "More results exist" note shows
  (unit test of the merge helper and component tests).
- [ ] AC3 REQ-WEB-005: the search text is in `?q=`; loading the page with `?q=PO-4711` runs the
  search and fills the input; text under 2 characters runs no search.
- [ ] AC4 Recent inbound files: the list shows at most 10 inbound files of the last 7 days, newest
  first, each linking to its trace, and a link to the Inbound screen; with none, the empty state text
  shows (component tests).
- [ ] AC5 Section 15 roles: a Viewer, Operator, Developer and Admin each see the same landing page;
  the page requests no `downloadUrl` or `tree` (asserted on the operation documents) and shows no
  action button other than search.
- [ ] AC6 REQ-SEC-015, Q-966: in the cross-scope harness, scoped Bob running each landing operation
  gets only artifacts of partner P: no Q artifact and no partnerless file in any search or in the
  recent files list, and the UUID lookup of an out-of-scope id answers exactly as an unknown id
  (null), while unscoped Ada gets all of them.
- [ ] AC7 Partner names: a trace card shows `RetailCo → Acme` (names) where it showed codes; the code
  is in the element's `title` and in visually hidden text; a missing partner shows "–" (component
  test). With 80-character names the card keeps its width, both names are truncated with an ellipsis
  and the arrow stays visible (component test on classes or a Playwright layout check).
- [ ] AC8 Q-1047 derivation (unit tests of `rootPartners`): root with its own partners → returned
  unchanged; two inbound documents RetailCo → Acme → derived RetailCo → Acme; documents RetailCo →
  Acme and Globex → Acme → several; one document with an unknown sender and one RetailCo → Acme →
  several; no documents, or documents without partners → none; outbound documents and outbound
  files are ignored.
- [ ] AC9 Q-1047 display: the root card and the root's details panel show "RetailCo → Acme (from its
  documents)" for a derived pair, "Several partners" for several and "– → –" for none; a non-root
  node is unaffected (component tests).
- [ ] AC10 REQ-WEB-007: the landing page is fully usable by keyboard (input, submit, every result
  and recent link, "See all inbound files"); the a11y audit journey covers `/trace` (axe, light and
  dark, no violations), and a trace with long partner names passes axe.
- [ ] AC11 E2E: a Playwright test against the mock API signs in, opens Trace from the left menu,
  sees the recent files, searches `PO-4711`, opens a result and lands on its trace with the card
  showing partner names.

## Test plan
Vitest unit tests for `rootPartners` and the search-merge helper (AC2, AC8); React Testing Library
tests for `TraceLanding`, `NodeFacts` and `NodeDetails` with the web trace fixture
(`apps/web/test/trace-fixture.ts`; give its root no partners and its documents RetailCo → Acme)
(AC1 to AC5, AC7, AC9); cross-scope rows in the API harness (AC6); Playwright: a landing page spec
beside `apps/web/e2e/trace.spec.ts` and the a11y audit row change (AC10, AC11). Do not change the
shared mock fixtures in `packages/graphql/src/mocks/fixtures.ts`, where the mock received file has
partners, unless a test needs it; then add a lineage rather than editing an existing one.

## Out of scope (P8 backlog follow-ups if wanted)
Writing partner ids on received files in the engine (Q-1047 option 2), and any change to what a
partner scope covers (Q-966); new GraphQL fields or filters (for example a free-text search over all
fields, or a partner filter on the landing page); search as you type; changes to the command
palette; the List tab's columns.

## Frozen contracts
None. No change to `apps/api/schema.graphql`, `packages/ports/src`, `packages/tracking/src/keys.ts`
or `packages/db/schema`. No CR.

## Risks
- If the spec owner picks Q-1047 option 2, item 3 changes to an engine package of its own; items 1
  and 2 stand, and `rootPartners` already prefers stored partners, so it can stay.
- The a11y audit journey runs only on the local stack (`@e2e-stack`), which CI does not run (P8
  backlog follow-up of WP-842); also run axe in the mock-API Playwright spec for the landing page.

## Size
About 1,000 to 1,400 changed lines including tests, not counting the regenerated codegen and
persisted documents.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
