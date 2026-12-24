# WP-314l: Holdout format 2: operator actions through the API, by role
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314f, WP-314k, WP-504b
Requirements: CR-037 section 9 (as approved); REQ-API-004, REQ-API-009, REQ-SEC-005; section 13 mutations `retryArtifacts`, `reprocessArtifacts`, `resendArtifacts`, `discardArtifacts`, `runRoute`, `publishMapping`, `testChannel`; section 15 role matrix; section 8 run modes (manual, retry, reprocess, resend)

> **Blocked until CR-037 is approved.** Build to CR-037 as approved.

## Goal
Scenarios can act as an operator, developer, viewer or admin of their tenant: retry, reprocess, resend (to the same or another channel), discard with a reason, run a route now, publish a mapping and test a channel, and can check that a role is refused. This gives set B its operator flows and set C its role checks below the console.

## Inputs
- CR-037 section 9 (`action`, `target`, `as`, `via`, `expect`).
- The section 13 mutations and `Run` (REQ-API-009); `UserError` codes (REQ-API-004); `FORBIDDEN` for a role below the action's minimum (section 15).
- `createScenarioTenant` (`src/local/target.ts`): the tenant, the seeded admin's membership and an admin API key; `effectiveKeyRole` (`apps/api/src/auth.ts`): an API key's scopes give its role.
- WP-314k: the scenario's own API instance, so the action's jobs reach the scenario's worker.
- Artifact ids: the runner finds the target artifacts with the WP-314f `match` reading, then passes their ids.

## Deliverables
- At tenant creation, memberships for the seeded developer, operator and viewer users and one API key per role with that role's scope, beside the admin key.
- `action` steps: resolve the target (artifacts by `match` with optional `count`, route, mapping or channel by code from the scenario's configuration), call the mutation with the key of `as`, then check `expect`: `ok` (no `errors`, and the returned run reaches `ok` within the step's wait), `forbidden`, `refused` (with optional `code`), `run-error`, `test-failed` (with optional `code`).
- Gate entry switched on (WP-314f). Symptoms name the step, action, role and outcome; no ids or values.

## Acceptance criteria
- [ ] AC1 A file that failed delivery (outbound channel pointed at a stopped twin) is retried by an `operator` after the twin is back, and reaches `sent` (section 8 retry, integration tag).
- [ ] AC2 `resend` with `channel` sends a sent file again on another outbound channel, and "No unexpected files" accepts it when listed.
- [ ] AC3 `discard` by a `viewer` with `expect: forbidden` passes and leaves the artifact unchanged; by an `operator` it ends `discarded`.
- [ ] AC4 `runRoute` on a route with an `sftp` inbound channel receives a file dropped before it, without waiting for the schedule (section 8 manual).
- [ ] AC5 `publishMapping` by a `developer` publishes a draft from the bundle and the next file uses the new version; by an `operator` it is `forbidden`.
- [ ] AC6 `testChannel` on a channel with a wrong secret and `expect: test-failed`, `code: CHANNEL_AUTH`, passes (REQ-CH-005).
- [ ] AC7 No report line holds an id, key or reason text.

## Test plan
- Unit tests with a fake API for target resolution and outcome checks.
- Integration tests (integration tag) with synthetic scenarios on the local stack.

## Out of scope
- Console journeys (WP-314m). Inviting users through the API (the seeded users are enough).

## Size
About 700 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
