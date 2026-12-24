# WP-309c: Serve the scheduled-run ingest and keep schedules in sync
Phase: P3 · Packages: apps/worker (worker handlers, local entry), apps/api (snapshot publish path) · Depends on: WP-309b, WP-310, WP-311
Requirements: REQ-ARC-002, REQ-ARC-005, REQ-CH-002, REQ-CH-007, REQ-ENG-009; section 4 "Scheduler" row, "Local topology", "AWS topology"; section 8 "Run modes" (scheduled) and "Physical jobs" (`ingest`); section 6 `apps/worker` ("local.ts runs all + scheduler"); Q-256, Q-283; Q-289 (this plan)

## Goal
WP-309b (PR #205) built the `ingest` handler (`createIngestHandler`) and `syncSchedules`, but nothing serves or calls them. `createEngineHandlers` registers no `ingest` stage, so `createWorker` fails every `ingest` message (`engine.queue_without_handler`). No caller keeps the `ScheduleStore` in step with the channels' crons. This package wires both in. The `ingest` queue is served by `createIngestHandler` in the local worker and in the `job-ingest` Lambda entry, which share `createWorker` (REQ-ARC-005). Schedules are synced from the config snapshots, as Q-289's reading says. After this, a polling inbound channel with a cron runs on its own under `pnpm dev`.

## Inputs
- `@spur/engine`: `createIngestHandler(deps: EngineDeps): JobHandler` (its doc comment: serve it "as `{ ...createEngineHandlers(deps), ingest }`"), `syncSchedules(deps: { schedules, tracking, log }, tenantId, config)`, `scheduleTarget`, `scheduleIdOf`.
- `@spur/ports` `ScheduleStore` (`upsert`, `remove`), `AdapterSet.schedules`. `@spur/adapters-local` `CronScheduleStore`, which sends to `ingest` and which the local runtime already builds (`apps/worker/src/local/runtime.ts`), and `MemoryScheduleStore`.
- `apps/worker/src/worker.ts` `createWorker`, `apps/worker/src/lambda/ingest.ts`, `apps/worker/src/local/start.ts` (`startLocalWorker`, `SPUR_WORKER_TENANTS`, snapshot publishing under `memory`).
- `apps/api` snapshot publishing: `publishTenantConfig` through the sources' `publisher` (`apps/api/src/sources/*.ts`).
- Section 4: EventBridge Scheduler sends to SQS in AWS; node-cron runs inside the worker process locally.
- The `aws` adapter set and an EventBridge Scheduler `ScheduleStore` do not exist yet (WP-604). CDK wiring of the scheduler is WP-602.

## Deliverables
- `createWorker` serves `ingest` with `createIngestHandler` over the same `EngineDeps` as the other queues, so `apps/worker/src/lambda/ingest.ts` and the local consumer both get it with no change of their own (REQ-ARC-005). The ingest concurrency gate in the local worker keeps applying.
- Local worker (`startLocalWorker`): after the snapshots are in place, call `syncSchedules` once for each tenant in `SPUR_WORKER_TENANTS` with the runtime's `CronScheduleStore`, before the consumer starts. A failed sync for one tenant is logged (`worker.schedules_failed`, with no payload) and does not stop the worker. Following config changes while running follows Q-289 point 1: under the conservative reading, a restart picks them up, as for event sources today.
- API, AWS runtime only (Q-289 point 2, conservative reading): after a successful snapshot publish, call `syncSchedules` for that tenant with the published config and the runtime's `ScheduleStore`. A sync failure is logged and does not fail the mutation, because the next publish re-syncs (`syncSchedules` is version-gated and idempotent). Under `local` and `memory` the API does not sync, because node-cron runs in the worker. The switch is an explicit option of the API wiring, set from `SPUR_RUNTIME`, and tests inject a `MemoryScheduleStore`.
- The `apps/worker` README (or the local-runner doc WP-310 wrote) says that a cron change needs a worker restart locally, if Q-289 point 1 keeps that reading.

## Acceptance criteria
- [ ] AC1 `createWorker(adapters, …).ingest` given a tick job from `scheduleTarget(tenant, channel)` polls that channel and creates one run with trigger `schedule`. Before this change it failed the message (section 8 scheduled, REQ-ARC-005).
- [ ] AC2 The `job-ingest` Lambda entry and a direct call of `createWorker(...).ingest` with the same SQS event give the same `batchItemFailures` (REQ-ARC-005, REQ-ENG-009).
- [ ] AC3 `startLocalWorker` with a tenant whose snapshot has a `localdir` channel with `*/1 * * * *` upserts exactly one schedule, with id `scheduleIdOf(tenant, channel)`. A file dropped in the folder is received under a `schedule` run after the next tick, measured with a fake or short cron in the test (section 4 local topology, REQ-CH-002).
- [ ] AC4 A tenant whose sync throws is logged and skipped, and the other tenants' schedules are still set.
- [ ] AC5 With the API's schedule sync on (AWS runtime option) and a `MemoryScheduleStore`, publishing a config that adds a cron to an inbound channel upserts its schedule, and publishing one that removes it removes the schedule. A failing `ScheduleStore` leaves the mutation's payload without errors and logs `api.schedules_failed` (Q-289).
- [ ] AC6 Under `local` and `memory`, the API makes no `ScheduleStore` call on publish (Q-289).

## Test plan
- Unit tests in `apps/worker/test/` with the memory adapter set, a `MemoryScheduleStore` or a `CronScheduleStore` on a fake queue, and the `localdir` channel on a temp folder.
- API tests in `apps/api/test/` around the publish path with an injected `MemoryScheduleStore`.
- Test names carry the ids, for example `REQ-ARC-005 WP-309c AC1 the worker serves ingest with the tick handler`.

## Out of scope
- The EventBridge Scheduler `ScheduleStore` adapter and the `aws` adapter set (WP-604). CDK wiring of schedules and the `job-ingest` Lambda (WP-602).
- Following snapshot versions in a running local worker, unless Q-289 point 1 decides for it before this package starts.
- Changes to `createIngestHandler` or `syncSchedules` behaviour (WP-309b).

## Size
About 600 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
