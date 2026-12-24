# WP-309d: `runRoute` starts a manual poll of the route's inbound channels
Phase: P3 · Packages: packages/engine (runs/receive.ts, runs/ingest.ts), apps/cli (tests only) · Depends on: WP-309, WP-309b, WP-309c
Requirements: REQ-API-009, REQ-CH-002, REQ-CH-007, REQ-ENG-002, REQ-ENG-009, REQ-TRK-003, NFR-09; section 8 "Run modes" (Scheduled, Manual: "Same as scheduled, or one uploaded file"), "Physical jobs" (`ingest`); section 13 `runRoute`; CR-031 ("Completing a run"); Q-256, Q-283, Q-297 point 3 (decided 2026-12-24); Q-300 (this plan)

## Goal
Today `runRoute` (`packages/engine/src/runs/receive.ts`) finds the route and then throws `CONFIG_INVALID` ("The run mode \"poll\" is not available yet", SPEC-Q-256) for every known route, so the console's Run button and `spur run <routeCode>` cannot start a run. The spec owner decided on 2026-12-24 (Q-297 point 3) that a follow-up to WP-309 wires `runRoute` to the ingest handler, so a known route starts a `MANUAL` run, and the API needs no change. When this is done, `runRoute` creates a run with trigger `manual` for the route, returns it at once (REQ-API-009), and sends one `ingest` job; the ingest handler (WP-309b, served since WP-309c) polls the route's pollable inbound channels into that run, as a scheduled tick polls, then seals the run so it completes when its files finish.

## Inputs
- `packages/engine/src/runs/receive.ts`: `runRoute`, `startReceiveRun`, `endEmptyRun`; `runs/deps.ts`: `createRun`, `currentRun`, `RunContext`; `runs/complete.ts`: `checkRun`.
- `packages/engine/src/runs/ingest.ts`: `createIngestHandler`, `handleTick`, `poll`, `tickRunId`; `runs/schedules.ts`: `scheduleTarget` (a scheduled job's `runId` names the schedule and never a run, SPEC-Q-283).
- `packages/engine/src/parse/config.ts` `inboundLegOf`; `@spur/ports` `CompiledRoute.inbound` (legs with `channelId` and `seq`), `CompiledChannel`, `ReceivedJob`, `JobQueue.send`.
- `@spur/channels`: `pollChannel` (the channel lease, REQ-CH-007, Q-049) and the registry, whose adapters have an optional `poll` method (only polling channel types have one).
- Q-256 (decided): one ingest job per channel poll, `artifactId` the channel id, stage `received`, no artifact lease; the job message schema does not change.
- Q-297 point 3 (decided) and WP-504b: `apps/api/src/sources/monitoring.ts` passes the run function's answer through; `apps/cli/src/run.ts` calls `runRoute` for `spur run <routeCode>`.
- CR-031: a run with several possible roots starts `open` and is sealed once its roots exist; an open run never completes.
- Q-300 (this plan): routes with no pollable channel, held channel leases, and how an empty manual run ends.

## Deliverables
1. **`runRoute`** (`runs/receive.ts`). Validation unchanged (tenant id, route id, actor; an unknown route is `NOT_FOUND`). Then:
   - The route's pollable inbound channels: its inbound legs in `seq` order, keeping each channel that is active and inbound in the snapshot and whose type's adapter has `poll`, each channel once. None: `CONFIG_INVALID` with `details { routeId, mode: 'poll' }` and no run written (SPEC-Q-300 point 1).
   - Create the run: trigger `manual`, `routeId`, `open: true`, a new id (`newId(clock)`).
   - Send one `ingest` job: `{ tenantId, artifactId: <first pollable channel id>, stage: 'received', attempt: 0, runId: <the run's id>, traceparent }`. The job schema is unchanged (Q-256).
   - If the send throws: seal the run, end it with `endEmptyRun` (it is empty, so it ends `error`), log `run.route_failed` and rethrow the error.
   - Log `run.route_started` with tenant, run, route and actor, and return the run (REQ-API-009).
   - Remove the SPEC-Q-256 refusal and its doc comment line; the doc comment describes the new flow.
2. **Ingest handler, manual jobs** (`runs/ingest.ts`). Before deriving a tick run id, read the run that `job.runId` names. If it exists with trigger `manual`, the job is a manual poll:
   - The run is not open (a redelivery after the seal): `checkRun` and ack, as for a sealed tick run.
   - Otherwise poll, one after another, every pollable inbound channel of the run's route (the same list as Deliverable 1, from the current snapshot) with `pollChannel` into this run id, through the same receive sink. Each poll's lease holder is the run id plus a random suffix, as for ticks. The run already exists, so files go straight to the sink.
   - A channel whose lease is held is skipped and logged (`ingest.manual_skipped`, with the channel id), as a scheduled tick is skipped (section 8, SPEC-Q-300 point 2). A channel whose poll fails is logged by the channel code as today; the next channel is still polled.
   - After the last channel: `sealRun`; then, if no channel was polled (all skipped) or any poll failed, `endEmptyRun` (which ends the run `error` only when it holds no artifact); then `checkRun` (SPEC-Q-300 point 3). Log `ingest.manual_done` with the numbers of received and failed files, never file names or payload.
   - The route is gone from the snapshot, or has no pollable channel any more: seal, `endEmptyRun`, `checkRun`, log `ingest.no_channel` and ack.
   - A run with that id but another trigger is logged (`ingest.unexpected_run`) and acked without polling.
   Every other job takes the tick path unchanged (SPEC-Q-256, SPEC-Q-283). A redelivered manual job whose run is still open re-polls the channels into the same run; the sink's file identity and the channels' remembered state keep each remote file received once (REQ-CH-002).
3. **Tests updated.** `packages/engine/test/runs/flow.test.ts` and `apps/cli/test/run.test.ts` no longer expect `CONFIG_INVALID` for a known route with a pollable channel; the CLI test's comment about WP-309b goes. The API's monitoring tests need no change (they use a stand-in run function, Q-297).
4. **Markers.** No SPEC-Q-256 refusal remains in `runRoute`. Code that follows a Q-300 reading is marked `// SPEC-Q-300`.

## Acceptance criteria
- [ ] AC1 `runRoute` for a route with a `localdir` inbound channel holding two files returns a run with trigger `manual`, status `running` and the route's id before either file is received, and sends exactly one `ingest` job naming that channel and the run (REQ-API-009, section 8 Manual, Q-297 point 3).
- [ ] AC2 Served by `createWorker(...).ingest` (WP-309c) on the memory adapter set, that job receives both files under the manual run, which is then sealed and ends `ok` with counts `{ pending: 0, ok: n, error: 0 }` once its documents are delivered (section 8 Manual: "Same as scheduled", CR-031).
- [ ] AC3 A route with two pollable inbound channels gets one run holding the files of both channels; the run is not sealed until both channels have been polled, and it completes once (CR-031, REQ-TRK-003).
- [ ] AC4 An unknown route is `NOT_FOUND` and writes no run; a route whose inbound channels are all non-polling (for example only `http-in`) is `CONFIG_INVALID` with `details.mode = 'poll'` and writes no run (SPEC-Q-300 point 1).
- [ ] AC5 A manual poll that finds no file ends its run `ok` with zero counts; one whose only channel's poll fails ends it `error` with zero counts; one whose only channel's lease is held by another poll skips it and ends the run `error` with zero counts (SPEC-Q-300 points 2 and 3, REQ-CH-007).
- [ ] AC6 A redelivered manual job after the seal polls nothing and acks; before the seal (the first delivery died mid-poll), it receives each remote file once into the same run, and the run completes once (NFR-09, REQ-CH-002).
- [ ] AC7 A send of the ingest job that throws leaves the run sealed and ended `error`, and `runRoute` rejects with the send's error.
- [ ] AC8 Scheduled ticks are unchanged: WP-309b's and WP-309c's acceptance criteria still pass, and a tick job (whose `runId` names no run) creates its own `schedule` run as before (SPEC-Q-283).
- [ ] AC9 `spur run <routeCode>` prints the new run's id and, with `--wait`, its final counts (WP-310 usage text), shown with a test on the memory adapter set.

## Test plan
- Engine tests in `packages/engine/test/runs/` on the memory adapter set with a `localdir` channel on a temp folder, a fake clock, a recording queue for AC1 (and one that throws for AC7), and a channel state store whose lease is held for AC5.
- A worker-level test that runs the job through `createWorker(...).ingest` for AC2.
- `apps/cli/test/run.test.ts` updated for AC9.
- Test names carry the ids, for example `REQ-API-009 WP-309d AC1 runRoute returns a manual run and sends one ingest job`.

## Out of scope
- Any change to the job message schema, the GraphQL schema, the API resolvers or the web console (Q-297: the API needs no change).
- Which route processes a file whose channel serves several routes: the receive sink picks the leg as it does for scheduled polls; the run names the route that was asked for.
- A net for a manual run left open because its ingest job was lost or its process died before the seal (CR-031 "Limits that remain"; CR-035 does not cover runs).
- Polling push channels (`http-in`, `as2`, `ses-in`, `s3` events).
- Scheduled runs and schedule sync (WP-309b, WP-309c).

## Size
About 400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
