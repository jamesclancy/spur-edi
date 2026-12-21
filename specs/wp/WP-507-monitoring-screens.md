# WP-507: Monitoring screens and search
Phase: P5 · Packages: apps/web (monitoring routes), packages/ui · Depends on: WP-506
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-006, REQ-WEB-007, REQ-WEB-008, REQ-WEB-010, REQ-API-009, REQ-API-011; section 14 screens Dashboard, Errors, Inbound, Documents, Outbound, Runs; section 15 role matrix

## Goal
Operators can watch and fix flows in the console. The Dashboard shows volumes, errors, overdue acknowledgements, channel health and recent runs, and every number drills into a filtered list. The Errors screen is a work queue with bulk retry and discard with a reason, and it links to the mapping at the failing line. Inbound, Documents and Outbound list artifacts with download, reprocess, retry, discard and resend as each role allows. Runs lists runs and starts a route now. A command palette (Cmd/Ctrl-K) finds artifacts by business reference, control number or filename and jumps to any config item. Lists paginate on the server, keep filters in the URL, and refresh every 5 seconds while the tab is visible. Everything runs against the mock API.

## Inputs
- Section 14 (rules, screens table), section 13 (`artifacts`, `artifact`, `runs`, `run`, `stats`, actions, `Artifact` fields), section 8 (stages, statuses, error codes, run modes), section 15.
- WP-506: shell, typed documents, `DataTable`, `Time`, `RoleGate`, Playwright and axe setup.
- Open: Q-026 (reference match mode for the search box hint).
- Decided: Q-078 (runs list, `Stats` totals with `ackOverdue`, and channel last success come through the WP-504 CR; the screens build against the mock API's `runs`, `stats` and `Channel.lastSuccessAt`). The GraphQL `Stats` type has no partner breakdown, so per-partner numbers use `artifacts` with `partnerId` for the first page only, or are left out and listed as follow-ups.
- Q-069: `cmdk` is allowed for the command palette, subject to the section 17 license gate.

## Deliverables
Routes under `apps/web/app/t/[tenant]/`:
- Dashboard `/`: `stats` totals and series for a selectable range (default last 24 hours, hourly), `errorsByCode`, overdue acknowledgements (`ackOverdue`), channel health from `channels { active lastSuccessAt }`, and the latest runs. Each number links to the matching filtered list. Per-partner volumes as described under Q-078 above.
- Errors `/errors`: `artifacts(filter: { status: [ERROR] })` grouped by error code, and by partner from the loaded page (Q-078). Multi-select, then bulk `retryArtifacts`, or `discardArtifacts` with a required reason in a dialog. Each `MAPPING_*` error shows "open mapping" linking to `/config/mappings/[id]?line=<n>` from `error.details` where present. Per-id `UserError`s from a bulk action show next to the rows.
- Inbound `/inbound`: `direction: IN, kind: FILE`. Download (operator) through `downloadUrl`, reprocess (operator), open trace.
- Documents `/documents`: `kind: DOCUMENT`. A detail panel with Tree (`tree`, operator), Raw (download of the document's bytes, operator) and Output (translated children) views. Retry and discard (operator).
- Outbound `/outbound`: `direction: OUT, kind: FILE` with `ackState` and `ackDueAt`. Resend, and resend to another outbound channel picked from `channels(direction: OUT)` (operator).
- Runs `/runs`: runs with trigger, status, counts and duration. "Run route now" (operator) calls `runRoute` and then polls `run(id)` until it ends (REQ-API-009).
- Shared: filter bars for every `ArtifactFilter` field the screen uses, kept in URL search params (REQ-WEB-005). Time range required, as `ArtifactFilter.from` and `to` are non-null. Auto-refresh every 5 seconds while `document.visibilityState === 'visible'`, paused when hidden (REQ-WEB-006).
- Command palette (REQ-WEB-010), built on `cmdk` (Q-069): Cmd/Ctrl-K opens a dialog. Text input searches `artifacts` by `businessRef`, `controlRef` and `filename` over a default window (the last 400 days, the REQ-BLOB-003 metadata retention), and config items (partners, channels, routes, rules, grammars, mappings, code lists) by code or name. Enter jumps to the artifact's trace or the config page.
- Actions call the API and show the returned `Run` or `BulkPayload`. The UI hides or disables actions below the user's role (REQ-WEB-004).

## Acceptance criteria
- [ ] AC1 Each of the six screens renders from the mock API with server pagination. Changing a filter updates the URL, and opening that URL in a new tab shows the same rows (REQ-WEB-005).
- [ ] AC2 Lists refetch every 5 seconds while visible and stop while the tab is hidden, checked with fake timers and the visibility API (REQ-WEB-006).
- [ ] AC3 Every Dashboard number links to a list whose filter reproduces it (section 14 "Drill into any number").
- [ ] AC4 On Errors, selecting rows and choosing retry calls `retryArtifacts` with those ids and shows the returned run. Discard requires a non-empty reason before it calls `discardArtifacts` (section 14).
- [ ] AC5 A viewer sees no download, retry, reprocess, resend, discard or run-route controls on any screen. An operator sees all of them (REQ-WEB-004, section 15).
- [ ] AC6 Outbound "resend to another channel" lists only outbound channels and passes the chosen `channelId` to `resendArtifacts`.
- [ ] AC7 "Run route now" shows the run, polls `run(id)` until `status` is not `RUNNING`, then shows the counts (REQ-API-009).
- [ ] AC8 Cmd/Ctrl-K opens the palette by keyboard. Typing a business reference, a control number or a filename lists matching artifacts. Typing a partner code lists the partner. Enter navigates to the trace or config page (REQ-WEB-010).
- [ ] AC9 Times show in the user's time zone with UTC on hover on every list (REQ-WEB-008).
- [ ] AC10 Every screen passes axe with no serious or critical violations in light and dark themes, and every action is reachable by keyboard (REQ-WEB-007).

## Test plan
- Component tests with Testing Library and mocked GraphQL responses (AC2, AC4 to AC6, AC9).
- Playwright e2e against `pnpm api:mock` for AC1, AC3, AC7, AC8, AC10.
- Test names carry ids, for example `REQ-WEB-006 lists pause refresh when hidden`.

## Out of scope
- The trace page (WP-508). Config screens and the mapping studio (WP-509, WP-511).
- API or schema changes. A screen element the schema cannot serve is left out and listed in the PR follow-ups.

## Size
If the diff will clearly exceed about 1,500 changed lines, deliver Dashboard, Errors and Inbound with the palette first (AC1 to AC5, AC8 to AC10 for those screens), then stop and report, so the planner can split Documents, Outbound and Runs into a follow-up.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
