# WP-514: Monitoring screens for documents, outbound and runs
Phase: P5 · Packages: apps/web (documents, outbound and runs routes), packages/ui, packages/graphql (mock run completion only) · Depends on: WP-507
Requirements: REQ-WEB-004, REQ-WEB-005, REQ-WEB-006, REQ-WEB-007, REQ-WEB-008, REQ-API-009, REQ-API-011; section 14 screens Documents, Outbound, Runs; section 15 role matrix

## Goal
The rest of the monitoring console. Documents lists parsed and translated documents, with a detail panel showing the tree, the raw bytes and the translated output, and lets operators retry and discard. Outbound lists sent files with their acknowledgement state and lets operators resend, either to the same channel or to another outbound channel. Runs lists runs with trigger, status, counts and duration, and lets operators run a route now and watch the run until it ends. All three screens reuse the WP-507 list pieces: server pagination, filters in the URL, and refresh every 5 seconds while the tab is visible. Everything runs against the mock API. This package was split out of WP-507 after PR #41 (WP-507 AC6 and AC7, and the parts of AC1, AC2, AC5, AC9 and AC10 for these three screens); the criterion numbers below are the WP-507 ones.

## Inputs
- Section 14 (rules, screens table rows Documents, Outbound, Runs), section 13 (`artifacts`, `artifact`, `runs`, `run`, `channels`, `retryArtifacts`, `resendArtifacts`, `discardArtifacts`, `runRoute`, `Artifact` fields `tree`, `children`, `downloadUrl`, `ackState`, `ackDueAt`), section 8 (stages, statuses, run modes), section 15.
- WP-506: shell, typed documents, `DataTable`, `Time`, `RoleGate`, Playwright and axe setup.
- WP-507 (PR #41): `ScreenGate`, `src/lib/artifact-filter.ts` (URL params to `ArtifactFilter` under a fixed base filter), `src/components/monitoring.tsx` (list hook with 50 rows per server page and the visibility-aware 5 second refresh, time range select, action result live region), the discard-with-reason dialog from Errors, and the on-click `artifact(id) { downloadUrl }` download from Inbound. The Dashboard already links to `/documents`, `/outbound` and `/runs` with filter params; these screens must read them.
- Decided: Q-078 (the screens build against the mock API's `runs`).
- Open questions raised in PR #41 that may touch these screens: Q-139 (how bulk `UserError.field` names an id).

## Deliverables
Routes under `apps/web/app/t/[tenant]/` (replacing the placeholders):
- Documents `/documents`: `kind: DOCUMENT`. A detail panel with Tree (`tree`, operator), Raw (download of the document's bytes, operator) and Output (translated children) views. Retry and discard (operator).
- Outbound `/outbound`: `direction: OUT, kind: FILE` with `ackState` and `ackDueAt`. Resend, and resend to another outbound channel picked from `channels(direction: OUT)` (operator).
- Runs `/runs`: runs with trigger, status, counts and duration. "Run route now" (operator) calls `runRoute` and then polls `run(id)` until it ends (REQ-API-009).
- Shared, for these three screens: filter bars for every `ArtifactFilter` field the screen uses, kept in URL search params (REQ-WEB-005), with the required time range. Auto-refresh every 5 seconds while `document.visibilityState === 'visible'`, paused when hidden (REQ-WEB-006). Actions call the API and show the returned `Run` or `BulkPayload`. The UI hides or disables actions below the user's role (REQ-WEB-004).
- Mock API (`packages/graphql`): PR #41 found that a run started by the mock `runRoute` stays `RUNNING` forever, so AC7 cannot be proven end to end. Change the mock run behaviour so a run started by `runRoute` reaches a terminal status with counts, deterministically, through the `Clock` or a fixed number of `run(id)` reads. Make the change wherever the mock runs area lives when work starts (`src/schema/runs.ts` today, or the runs area of `createMockSources` if WP-504 or WP-513 has moved it). The emitted SDL must not change.

## Acceptance criteria
- [ ] AC1 (Documents, Outbound, Runs) Each screen renders from the mock API with server pagination. Changing a filter updates the URL, and opening that URL in a new tab shows the same rows (REQ-WEB-005).
- [ ] AC2 (Documents, Outbound, Runs) Lists refetch every 5 seconds while visible and stop while the tab is hidden, checked with fake timers and the visibility API (REQ-WEB-006).
- [ ] AC5 (Documents, Outbound, Runs) A viewer sees no download, retry, resend, discard or run-route controls on these screens. An operator sees all of them (REQ-WEB-004, section 15).
- [ ] AC6 Outbound "resend to another channel" lists only outbound channels and passes the chosen `channelId` to `resendArtifacts`.
- [ ] AC7 "Run route now" shows the run, polls `run(id)` until `status` is not `RUNNING`, then shows the counts (REQ-API-009).
- [ ] AC9 (Documents, Outbound, Runs) Times show in the user's time zone with UTC on hover on every list (REQ-WEB-008).
- [ ] AC10 (Documents, Outbound, Runs) Every screen passes axe with no serious or critical violations in light and dark themes, and every action is reachable by keyboard (REQ-WEB-007).

## Test plan
- Component tests with Testing Library and mocked GraphQL responses (AC2, AC5, AC6, AC9).
- Playwright e2e against `pnpm api:mock` for AC1, AC7, AC10. AC7 relies on the mock run change above.
- A unit test in `packages/graphql/test/` that a mock run started by `runRoute` reaches a terminal status, and the existing schema check showing the emitted SDL is unchanged.
- Test names carry ids, for example `REQ-API-009 run route now polls until the run ends`.

## Out of scope
- Everything WP-507 delivers: Dashboard, Errors, Inbound, the command palette and the shared list pieces (reuse them, do not rebuild them).
- The trace page (WP-508). Config screens and the mapping studio (WP-509, WP-511).
- Real resolvers for these screens (WP-504).
- API or schema changes, and any edit to `apps/api/schema.graphql`. A screen element the schema cannot serve is left out and listed in the PR follow-ups.

## Size
The three screens reuse the WP-507 pieces, so the package should stay under about 1,500 changed lines. If the diff will clearly exceed that, deliver Outbound and Runs with the mock change first (AC6, AC7, and AC1, AC2, AC5, AC9, AC10 for those two screens), then stop and report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
