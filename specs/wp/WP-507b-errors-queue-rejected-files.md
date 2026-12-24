# WP-507b: Rejected outbound files in the Errors queue
Phase: P5 · Packages: apps/web (Errors screen, monitoring queries), packages/graphql (mock world fixtures only) · Depends on: WP-507, WP-504, WP-504b, WP-308b
Requirements: REQ-ACK-003 ("Rejected creates an Errors queue entry with `ACK_REJECTED`"), REQ-WEB-004, REQ-WEB-005, REQ-WEB-006, REQ-API-011; section 14 Errors screen; section 15 role matrix; Q-258 point 2, CR-034 "Effects on other packages"; Q-290 (this plan)

## Goal
A partner's rejection of a file we sent shows in the Errors queue. Q-258 point 2 and CR-034 keep a rejected outbound file `ok` at stage `sent`, with `ackState = rejected` and an `ACK_REJECTED` error on the artifact. The Errors screen lists only `status: [ERROR]` (`apps/web/src/components/errors-screen.tsx`, `BASE`), so a rejection never appears there, although REQ-ACK-003 says it creates an Errors queue entry. This package adds those files to the queue, using filters the API already has.

## Inputs
- Frozen `apps/api/schema.graphql` `ArtifactFilter`: `status: [ArtifactStatus!]`, `ackState: [AckState!]`, `kind`, `direction`, `from`, `to`. Fields are ANDed, so one query cannot ask for "status error OR ackState rejected".
- `apps/web/src/components/errors-screen.tsx` (`BASE`, grouping by code and partner, bulk retry and discard), `apps/web/src/lib/artifact-filter.ts`, `useArtifactList`.
- Actions available to an operator: `retryArtifacts` (needs `error`), `discardArtifacts` (needs `queued` or `error`) and `resendArtifacts(ids, channelId)` (sent outbound files). The last is real once WP-504b lands.
- Q-290 (this plan): how the two sets are shown and which actions apply to a rejected file.

## Deliverables
Following Q-290's conservative reading (adjust if the spec owner decides otherwise before work starts):
- The Errors screen shows a second section, "Rejected by partner", fed by its own server-paginated list with filter `{ kind: FILE, direction: OUT, ackState: [REJECTED] }` and the screen's time window and filters. The existing section keeps `status: [ERROR]` unchanged.
- Grouping by error code and partner works in the new section too. A rejected file's code is `ACK_REJECTED`, from `Artifact.error`, and its partner is `toPartner`.
- Row actions for rejected files: "Resend" (calls `resendArtifacts`, optionally to another outbound channel) and a link to the artifact detail and trace. Retry and discard are not offered for these rows, because the status table does not allow them on an `ok` file.
- The filter state of the new section lives in URL search params, prefixed so that both lists can be paged separately (REQ-WEB-005), and it refreshes every 5 seconds while visible (REQ-WEB-006).
- The mock world gains at least one rejected outbound file, so `pnpm api:mock` and the e2e tests show the section.

## Acceptance criteria
- [ ] AC1 An outbound file with `status = ok`, `stage = sent` and `ackState = rejected` in the time window appears in the "Rejected by partner" section with code `ACK_REJECTED` and its partner, and not in the error section (REQ-ACK-003, Q-258).
- [ ] AC2 A file whose `ackState` later becomes `accepted` (CR-034 decision 1, latest replaces) no longer appears after the next refresh (REQ-WEB-006).
- [ ] AC3 The error section's results and its bulk retry and discard are unchanged for `status = error` artifacts (WP-507 criteria still pass).
- [ ] AC4 Selecting rejected files and choosing Resend calls `resendArtifacts` with their ids and shows the returned run. Per-id `UserError`s show on their rows (REQ-API-009, REQ-API-004).
- [ ] AC5 Each section pages on the server with its own cursor kept in the URL, and a shared link restores both (REQ-WEB-005).
- [ ] AC6 Viewers see both sections and no actions; operators see the actions (section 15).
- [ ] AC7 The screen meets WCAG 2.2 AA in the existing axe check (REQ-WEB-007).

## Test plan
- Component tests next to the Errors screen tests, on the mock world.
- One Playwright e2e case against `pnpm api:mock` for AC1, AC4 and AC5.
- Test names carry the ids, for example `REQ-ACK-003 WP-507b AC1 a rejected file shows under Rejected by partner`.

## Out of scope
- Counting rejected files in Dashboard `errors` or `StatsTotals.errors` (`byStatus.error`, CR-033). That changes a stats meaning and needs the spec owner. It is recorded in Q-290.
- Any GraphQL schema or port change.
- An error-code filter on the server (Q-078 limitation; grouping stays per loaded page).

## Size
About 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
