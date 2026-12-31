# WP-910: Contextual help links in the console, and the guide served under /docs
Phase: P9 · Packages: apps/web (help link component and link map, serving the built guide under `/docs`, `proxy.ts` public path, security headers for `/docs`), tools/docs-site (copy step into the console build only) · Depends on: WP-901, WP-903, WP-904, WP-905, WP-906, WP-907, WP-908, WP-909, WP-912, WP-913, WP-914, WP-918, WP-919, WP-507, WP-509, WP-512, WP-534, WP-535, WP-828, WP-829, WP-843
Requirements: REQ-WEB-002, REQ-WEB-004, REQ-WEB-007, REQ-WEB-009, REQ-ENG-007; section 14 screens; Q-1123; P9 backlog entry 1 ("contextual help links from the console")

## Goal
Every console screen links to the guide page that explains it; a channel form links to the generated
settings reference of the selected type and direction; an error shown with its help text links to that
error code's reference entry. The links open the guide the console itself serves under `/docs`, so they
work in every deployment, offline included, and a test proves every link target exists.

## Inputs
Q-1123 (decision: option (a)); WP-901's built site and `index.json`; the guide pages of WP-903 to
WP-909, WP-912 to WP-914 and WP-919; the console screens of section 14; `apps/web/src/server/security-headers.ts` and `proxy.ts`
(WP-534, WP-535).

## Deliverables
1. The console build copies the built guide into the console's static assets under `/docs`. `/docs` is
   readable without signing in (it holds no tenant data) and is served with the console's security
   headers; the pages need no script and no inline style that the policy refuses.
2. One help link map: screen to guide page and anchor; channel type and direction to reference anchor;
   error code to reference anchor. One small `HelpLink` component with an accessible name that says
   where it goes; links open in the same tab unless the user asks otherwise.
3. Help links in the header of every screen in the section 14 table under `/t/[tenant]` (monitoring,
   config, admin; the Users and keys, Sign-in and Webhooks screens link the access, sign-in and
   webhook guides, the grammar list and "New grammar" dialog link the getting-grammars guide, and the
   MCP payload toggle links the MCP guide), on the channel form (follows the selected type and direction), on envelope and
   partner forms, and beside each error's help text wherever `ArtifactError.help` is shown.
4. A unit test that every target in the map exists in `index.json`; an e2e test that opens a help link
   from the Channels screen and lands on the right anchor; an axe audit of three guide pages in both
   themes.

## Acceptance criteria
- [ ] AC1 Every link-map target exists in the built site's page and anchor index (unit test); a
  deliberately wrong anchor fails it.
- [ ] AC2 Every section 14 screen under `/t/[tenant]` shows a help link to its guide page (test over
  the route list).
- [ ] AC3 The channel form's link follows the selected type and direction to its reference anchor
  (component test; REQ-WEB-009); each shown error with help text links to its code's anchor
  (REQ-ENG-007).
- [ ] AC4 `/docs` pages load signed out, set the console's security headers, and run no script
  (e2e and header test; REQ-WEB-002).
- [ ] AC5 Help links are keyboard reachable with visible focus; axe finds no serious issue on the
  sampled guide pages in light and dark themes (REQ-WEB-007).
- [ ] AC6 Help links show for every role, since reading the guide needs no permission; no action
  control changes (REQ-WEB-004).

## Test plan
Vitest unit and component tests in `apps/web`; one Playwright test and the axe audit.

## Out of scope
Guide content (WP-903 to WP-909, WP-912 to WP-914, WP-919); hosting the guide outside the console (Q-1123); search inside the
guide; changes to GraphQL.

## Frozen contracts
None. `apps/api/schema.graphql` is not touched; `ArtifactError.help` is used as it is.

## Size
About 700 to 1,100 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
