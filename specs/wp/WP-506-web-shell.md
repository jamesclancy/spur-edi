# WP-506: Web shell: auth, tenant routing, layout, design system
Phase: P5 · Packages: apps/web, packages/ui · Depends on: WP-001, WP-002, WP-008
Requirements: REQ-WEB-001, REQ-WEB-002, REQ-WEB-003, REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-WEB-008, REQ-API-006 (web manifest), REQ-SEC-002; section 14 screens table (navigation and minimum roles); section 15 role matrix; ADR-009, ADR-010

## Goal
The console exists as a Next.js 16 App Router app that a user can sign into and move around in, built against the WP-008 mock API. Sign-in is OIDC authorization code with PKCE in route handlers. The session lives in an encrypted, httpOnly cookie, and tokens refresh on the server. `proxy.ts` protects every route under `/t/[tenant]`. A tenant switcher serves users in several tenants. The layout shows navigation for every section 14 screen, and hides or disables what the user's role cannot do. `packages/ui` holds the design system: tokens, light and dark themes, accessible primitives, and the shared data-table, time and role-gate components every later screen package uses. Server components fetch with the user's token. Client components use TanStack Query with the same typed documents from GraphQL Codegen, and the build emits the persisted-document manifest the API needs in production.

## Inputs
- Section 14 (rules, screens table), section 15 (role matrix), section 13 (REQ-API-006), section 5 frontend and UI kit rows, ADR-009 (Next.js 16, React 19.2, Tailwind 4, shadcn/ui on Radix, TanStack Table, GraphQL Codegen client preset, trusted documents, TanStack Query), ADR-010 (Cognito, generic OIDC).
- WP-008: committed `apps/api/schema.graphql` and `pnpm api:mock` on port 4000. WP-002: `mock-oauth2-server` in Docker Compose.
- Decided: Q-069 (web dependencies: `iron-session` for the encrypted session cookie, `@axe-core/playwright` for accessibility checks, each subject to the section 17 license gate), Q-070 (the selected tenant reaches the API in the `x-spur-tenant` header).

## Deliverables
- `apps/web`: Next.js 16 App Router, React 19.2, TypeScript strict, Tailwind CSS 4. `next dev` on port 3000 (section 4). Root script `pnpm dev:web`.
- Auth (REQ-WEB-002, REQ-SEC-002): route handlers `/auth/login`, `/auth/callback`, `/auth/logout` using `openid-client` with PKCE and state and nonce checks. Generic OIDC configured by issuer, client id and redirect URL, so `mock-oauth2-server` works locally and Cognito works in AWS. Refresh happens server-side before expiry. Logout clears the session and calls the issuer's end-session endpoint when it has one.
- Session (REQ-WEB-001): with `iron-session` (Q-069), an encrypted, httpOnly, `Secure` (outside localhost), `SameSite=Lax` cookie holding the tokens. Tokens never reach client JavaScript.
- `proxy.ts` (REQ-WEB-002): redirects unauthenticated requests under `/t/` to login with a return URL. Public paths are login, callback and static assets.
- Tenant routing (REQ-WEB-003): `/t/[tenant]/...` by tenant slug. `/` redirects to the user's tenant or a chooser. The tenant switcher lists `me.memberships`. A slug the user is not a member of shows a not-authorized page. The selected tenant reaches the API in the `x-spur-tenant` header on every request, server-side and through the route handler (Q-070).
- GraphQL client (REQ-WEB-001, REQ-API-006): GraphQL Codegen client preset over `apps/api/schema.graphql`, typed documents co-located with screens, persisted documents enabled. The build writes a manifest of operation hashes for the API. A server-side fetch helper attaches the session's access token. A client-side TanStack Query setup goes through a same-origin route handler that adds the token, so the token stays server-side. Generated files are written at build time and not committed, or, if committed, count as generated files.
- Layout: app shell with a navigation entry for every section 14 screen, grouped as Monitoring, Config and Admin. Entries for screens above the user's role are hidden (REQ-WEB-004). Pages for later packages are placeholders that render the screen title.
- `packages/ui`: design tokens, light and dark themes with a toggle that follows the system preference by default (REQ-WEB-007), shadcn/ui-style primitives on Radix (button, dialog, dropdown, input, select, tabs, toast, tooltip), and:
  - `DataTable`: TanStack Table with server pagination; filters, sort and cursor kept in URL search params so links can be shared (REQ-WEB-005).
  - `Time`: shows times in the user's time zone, with UTC on hover (REQ-WEB-008).
  - `RoleGate` and a `useCan(capability)` hook keyed to the section 15 matrix, which hides or disables controls (REQ-WEB-004).
- Playwright setup in `apps/web/e2e/` against the mock API and `mock-oauth2-server`, with `@axe-core/playwright` (Q-069) checks on every page (REQ-WEB-007). Root script `pnpm test:e2e` runs it.

## Acceptance criteria
- [ ] AC1 An unauthenticated visit to `/t/<slug>/` redirects to login. After sign-in against `mock-oauth2-server` with PKCE, the user lands back on the requested page (REQ-WEB-002).
- [ ] AC2 The session cookie is httpOnly and encrypted. Client JavaScript cannot read any token, checked through `document.cookie` and the client bundle (REQ-WEB-001).
- [ ] AC3 An access token near expiry is refreshed server-side, and the next server component fetch uses the new token without user action (REQ-WEB-002).
- [ ] AC4 A user with two memberships can switch tenants, and the URL changes to `/t/<other-slug>/`. A slug without membership shows the not-authorized page (REQ-WEB-003).
- [ ] AC5 Navigation shows exactly the screens whose minimum role in section 14 is at or below the user's role, tested for each of the four roles. `RoleGate` hides or disables a control per the section 15 matrix (REQ-WEB-004).
- [ ] AC6 A server component and a client component issue the same typed document. Both reach the API with the bearer token, and the client request goes through the same-origin handler (REQ-WEB-001).
- [ ] AC7 The production build emits a persisted-document manifest, and every operation the app sends in production mode is sent by hash (REQ-API-006).
- [ ] AC8 `DataTable` keeps page cursor, filters and sort in the URL. Reloading the URL restores the same view, and the next page is fetched from the server (REQ-WEB-005).
- [ ] AC9 `Time` renders in the browser's time zone and shows UTC on hover (REQ-WEB-008).
- [ ] AC10 Light and dark themes both pass axe with no serious or critical violations on the shell pages. Every navigation entry and the tenant switcher work by keyboard alone, with visible focus (REQ-WEB-007).

## Test plan
- Vitest with Testing Library for `packages/ui` components (AC5 `RoleGate`, AC8, AC9).
- Playwright e2e against `pnpm api:mock` and `mock-oauth2-server` for AC1 to AC4, AC6, AC10.
- A build test that checks the manifest (AC7).
- Test names carry ids, for example `REQ-WEB-003 tenant switcher changes the URL`.

## Out of scope
- Screen content (WP-507 to WP-512).
- OpenNext packaging, Cognito user pool and domains (WP-603).
- Any API change. The shell uses only fields in `apps/api/schema.graphql`.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
