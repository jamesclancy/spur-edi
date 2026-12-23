# WP-512: Admin screens and Gate G5 readiness
Phase: P5 · Packages: apps/web (admin routes, e2e suite), packages/ui · Depends on: WP-506, WP-502, WP-502b, WP-503, WP-504, WP-505, WP-522, WP-507, WP-514, WP-508, WP-509, WP-515, WP-523, WP-524, WP-510, WP-516, WP-511, WP-528, WP-310
Requirements: REQ-SEC-005, REQ-SEC-008, REQ-API-005, REQ-API-009, REQ-WEB-004, REQ-WEB-005, REQ-WEB-007, REQ-WEB-008; section 14 screens Users and keys, Config bundles, Audit log; section 17 end-to-end layer and Gate G5; section 15 role matrix

## Goal
Admins manage access and promotion in the console. They invite users and change roles. They create API keys, whose secret is shown once, and revoke them. They export, upload, preview and apply config bundles with a diff. They filter and export the audit log. This package also gets the console ready for Gate G5. The section 17 end-to-end journeys run with Playwright against the real API and local stack, not the mock. An accessibility audit covers every screen of the console. The integrator can then run holdout set C.

## Inputs
- Section 14 (Users and keys, Config bundles, Audit log rows), section 13 (`members`, `inviteUser`, `setRole`, `apiKeys`, `createApiKey`, `revokeApiKey`, `auditEvents`, `configBundles`, `exportConfig`, `previewConfigImport`, `applyConfigImport`, `createUpload`), section 15, section 17 (end-to-end journeys, Gate G5).
- WP-506: shell, `DataTable`, `Time`, `RoleGate`, Playwright and axe setup. WP-507 to WP-511 and WP-514 to WP-516: every other screen, for the e2e journeys and the audit.
- WP-502 to WP-505 and WP-522 (config bundles): real resolvers, so the journeys run against the real API. WP-310: `pnpm dev` processes a dropped file end to end on the local stack.
- Decided: Q-072 (`inviteUser` for v1: only users who have signed in once; no email), Q-076 (bundle diff and the apply run).
- Q-069: `@axe-core/playwright` (set up in WP-506) for the accessibility audit.

## Deliverables
Routes under `apps/web/app/t/[tenant]/admin/`:
- Users `/admin/users`: members with role, paginated (REQ-WEB-005). Invite by email with a role, through `inviteUser`. Change role through `setRole` with a confirmation.
- API keys `/admin/api-keys`: list with name, scopes, creator, last used and revoked state (REQ-WEB-008). Create with name and scopes, then show the secret once in a dialog with a copy control and a warning that it will not be shown again. Leaving the dialog discards it from client memory (REQ-SEC-005). Revoke with a confirmation.
- Config bundles `/admin/bundles`: list `configBundles` with version, source environment, creator, time and download (presigned). Export with a scope picker (all, or chosen partners, channels, routes, rules, grammars, mappings, code lists) through `exportConfig`. Upload a bundle through `createUpload(CONFIG_BUNDLE)`, then `previewConfigImport`, which shows the diff grouped by entity type with create, update and delete counts and a per-change before and after view. Apply sends the previewed `diffHash` to `applyConfigImport` and polls `run(id)` until it ends (REQ-API-009). A stale-hash `UserError` asks the user to preview again.
- Audit log `/admin/audit`: `auditEvents` with filters for entity type, entity id, actor, action and time range in URL params (REQ-WEB-005). A row expands to a before and after JSON diff. Export downloads the filtered events as CSV or JSON, built in the browser from all pages.
- Admin navigation and controls visible only to admins (REQ-WEB-004).
- End-to-end suite `apps/web/e2e/journeys/` against `pnpm dev` (real API, worker and web on the local stack, signing in through `mock-oauth2-server`). It covers the section 17 journeys: sign in, configure a route, drop a file, see it sent, retry an error, publish a mapping. Root script `pnpm test:e2e:stack`.
- Accessibility audit: an axe pass over every section 14 screen in light and dark themes, in one report (`apps/web/e2e/a11y-report.json`) for the gate review (Gate G5).

## Acceptance criteria
- [ ] AC1 An admin invites a user who has signed in once with a role, and the members list shows the new membership. Inviting an unknown email shows the `USER_NOT_FOUND` message telling the admin to have the person sign in first (Q-072). Changing a role calls `setRole` after confirmation and updates the list.
- [ ] AC2 Creating an API key shows the secret exactly once. After the dialog closes, the secret appears nowhere in the DOM, the client cache or `localStorage`. Revoke marks the key revoked (REQ-SEC-005).
- [ ] AC3 Bundle export with a scope calls `exportConfig` with that scope, and the new bundle appears with a download link.
- [ ] AC4 Uploading a bundle shows the `previewConfigImport` diff grouped by entity type. Apply sends the same `diffHash`, shows the run until it ends, and handles a stale-hash `UserError` by asking for a new preview (REQ-API-009).
- [ ] AC5 Audit filters live in the URL and narrow the list. Export produces a file containing exactly the filtered events (REQ-WEB-005, REQ-SEC-008).
- [ ] AC6 Developers, operators and viewers see no admin navigation, and opening an admin URL directly shows the not-authorized page (REQ-WEB-004).
- [ ] AC7 The section 17 journeys pass on the local stack against the real API: sign in; configure a route; drop a file and see it sent; retry an error; publish a mapping (section 17 end-to-end bar).
- [ ] AC8 The accessibility report covers every section 14 screen in both themes and lists no serious or critical issues (Gate G5).
- [ ] AC9 Admin screens are usable by keyboard alone, including dialogs and the diff view (REQ-WEB-007).

## Test plan
- Component tests with mocked GraphQL for the key-secret dialog and bundle diff view (AC2, AC4).
- Playwright against `pnpm api:mock` for AC1 to AC6, AC9.
- Playwright against `pnpm dev` on the local stack for AC7 and AC8, tagged e2e-stack.
- Test names carry ids, for example `REQ-SEC-005 api key secret shown once`.

## Out of scope
- Holdout set C itself, which builders never see (section 17). The integrator runs it.
- CLI bundle push and pull (WP-607).
- Fixing defects found by the journeys in other packages. Record them as follow-ups or bug-fix packages, each starting with a failing test.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
