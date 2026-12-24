# WP-504b: Monitoring actions, the API integration test and the CR-033 spec text
Phase: P5 · Packages: packages/graphql (runs schema module, sources, mock world), apps/api (monitoring source, wiring), specs/sections/07-data-model.md, specs/cr/CR-033.md · Depends on: WP-504, WP-309, WP-513
Requirements: REQ-API-004, REQ-API-005, REQ-API-008, REQ-API-009, REQ-ENG-001, REQ-SEC-001, REQ-SEC-008, REQ-SRCH-002; section 8 "Run modes" and status table; section 15 role matrix; CR-033; WP-504 AC5, AC6, AC7, AC11 (act half), AC12

## Goal
WP-504 (PR #211) delivered the read side of the monitoring API and, under its Size section, left the actions for a follow-up. This package finishes them, except `dryRunRoute` (WP-504c). `runRoute`, `submitInbound`, `retryArtifacts`, `reprocessArtifacts`, `resendArtifacts` and `discardArtifacts` stop running on the mock world in the real API. They call the WP-309 run functions and return a `Run` at once (REQ-API-009). The package also adds the API-level container test that WP-504's test plan asks for. It brings section 7 in line with CR-033 and corrects CR-033's backfill claim.

## Inputs
- `specs/wp/WP-504-monitoring-resolvers.md` (deliverables "Actions", AC5, AC6, AC7, AC11, AC12, test plan). PR #211 review follow-ups.
- `@spur/engine` `createRunFunctions(deps)` → `RunFunctions`: `runRoute(tenantId, routeId, actor)`, `submitInbound(tenantId, input, actor)`, `retryArtifacts`, `reprocessFiles`, `resendFiles(tenantId, ids, channelId, actor)`. Each returns `Run` or `BulkRun { run, problems: ItemProblem[] }`, where `ItemProblem` has `index`, `id`, `code` and `message`.
- `TrackingStore.transitionStatus` (status table: `queued` or `error` to `discarded`), `appendEvents`; `ctx.audit` and `resolveUploadKey` (purpose `INBOUND`) from WP-513.
- Frozen `apps/api/schema.graphql`: `RunPayload { run, errors }`, `BulkPayload { affected, errors }`, `UserError { field, code, message }`. None of these change.
- Today's code: `packages/graphql/src/schema/runs.ts` (actions on `ctx.data`), `packages/graphql/src/schema/uploads.ts` (`submitInbound`), `RunsSource` in `packages/graphql/src/sources/index.ts`, `apps/api/src/sources/monitoring.ts`.

## Deliverables
- `RunsSource` (or a new `ActionsSource` next to it) gains one method per action. The mock world implements them so that `pnpm api:mock` and the web e2e tests keep working. The resolvers in `schema/runs.ts` and `schema/uploads.ts` call `ctx.sources` only.
- Real source in `apps/api/src/sources/monitoring.ts`, built over `createRunFunctions` with the API's adapter set. The actor is the principal's user id or API key id. The tenant comes from the principal only.
  - `runRoute(routeId)` and `submitInbound(channelId, uploadKey)` return trigger `MANUAL`. `submitInbound` resolves the key with `resolveUploadKey` (purpose `INBOUND`). A key of another tenant, or one with the wrong purpose, gives a `UserError` on `uploadKey`.
  - `retryArtifacts(ids)`, `reprocessArtifacts(ids)` and `resendArtifacts(ids, channelId)` map each `ItemProblem` to `UserError { field: ["ids", "<index>"], code, message }` (REQ-API-004). Valid ids still proceed.
  - `discardArtifacts(ids, reason)` moves each `queued` or `error` artifact to `discarded` through `transitionStatus` and appends an event carrying the reason. It returns `BulkPayload.affected` and a `UserError` per id it could not move (unknown id, other status).
  - Audit (REQ-SEC-008, REQ-API-008): `resendArtifacts` and `discardArtifacts` each write one audit event naming the ids, the run (resend) and the reason (discard).
- An integration test in `apps/api/test/` with OpenSearch and DynamoDB Local containers, tagged integration. It covers WP-504 AC1, AC2, AC4 and AC13 through GraphQL over the real adapters, and one action (`retryArtifacts`) end to end. Add DynamoDB Local to apps/api's integration setup, which today has none (PR #211).
- Spec text (CR-033 "Section 7" items, left to the spec owner in PR #211):
  - `specs/sections/07-data-model.md`: add the GSI4 row to the index table (`GSI4 run list (sparse)`, PK `T#<t>#RUNS`, SK `<startedAt>#<runId>`, "List a tenant's runs by start time (CR-033)"). Add to the "State entry" row: "`sys.channel.<channelId>` / `health`: channel poll and delivery health (Q-049), the source of `Channel.lastSuccessAt` (CR-033)".
  - `specs/cr/CR-033.md`, "Contract suites and adapters to update", last bullet: replace the claim that DynamoDB backfills GSI4 from existing run items. Run items written before the change carry no `GSI4PK`/`GSI4SK`, so DynamoDB does not index them. Those runs stay out of `runs` until they are written again. Nothing was deployed, so only existing local tables are affected. Add a dated correction note under the Decision.

## Acceptance criteria
- [ ] AC1 (WP-504 AC5) `retryArtifacts` on `error` artifacts returns a `Run` with trigger `RETRY` at once, and each artifact is `queued` at its failed stage. An `ok` id gets a `UserError` with `field: ["ids", "<index>"]` and stays unchanged, while the other ids proceed (section 8, REQ-ENG-001, REQ-API-009, REQ-API-004).
- [ ] AC2 (WP-504 AC6) `reprocessArtifacts` returns trigger `REPROCESS`, and the old descendants become `superseded`. `resendArtifacts` returns trigger `RESEND`, and with `channelId` it targets that channel. `runRoute` and `submitInbound` return trigger `MANUAL`. A non-file id for reprocess, or an unsent file for resend, gets a per-id `UserError` (section 8 run modes, REQ-API-009).
- [ ] AC3 (WP-504 AC7) `discardArtifacts` moves `queued` and `error` artifacts to `discarded`, records the reason as an artifact event and as one audit event, and returns `affected`. Artifacts in any other status get a `UserError` and stay unchanged (section 8 status table, REQ-SEC-008).
- [ ] AC4 `resendArtifacts` writes one audit event naming the ids and the run (REQ-SEC-008).
- [ ] AC5 (WP-504 AC12) Viewers get `FORBIDDEN` on every action of this package. Operators can call all of them (section 15).
- [ ] AC6 (WP-504 AC11, act half) A caller of tenant A gets per-id `UserError`s (unknown id) for tenant B's artifact ids, `runRoute` on tenant B's route and `submitInbound` with tenant B's upload key fail, and no store call carries any tenant id but the principal's (REQ-SEC-001).
- [ ] AC7 `pnpm api:mock` still serves every action from the mock world, and the existing web e2e tests that use the actions pass unchanged.
- [ ] AC8 The integration test runs WP-504 AC1, AC2, AC4 and AC13 and a `retryArtifacts` round trip on OpenSearch and DynamoDB Local (WP-504 test plan, REQ-SRCH-002).
- [ ] AC9 Section 7 has the GSI4 row and the channel health note, and CR-033 no longer claims a GSI4 backfill.

## Test plan
- Unit tests in `apps/api/test/monitoring.test.ts` (or a new `monitoring-actions.test.ts`) on the memory adapter set with the real run functions (AC1 to AC7).
- Resolver tests in `packages/graphql/test/` for the mock world and role checks.
- One integration test in `apps/api/test/` with Testcontainers (AC8), tagged integration.
- Test names carry the ids, for example `REQ-API-009 WP-504 AC5 retryArtifacts returns a RETRY run at once`.

## Out of scope
- `dryRunRoute` (WP-504c). The Errors screen's handling of rejected files (WP-507b).
- Engine behaviour of the runs (WP-309). Any change to `apps/api/schema.graphql` or another frozen contract.
- The stale "three sparse indexes" comment in `packages/tracking/src/keys.ts` (frozen; spec owner).
- Trace truncation signalling and the batched channel health loader (PR #211 non-blocking notes).

## Size
About 1,200 changed lines: about 450 of source, 550 of tests and 200 of integration setup, plus spec text.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
