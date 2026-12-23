# WP-310: Local runner, `pnpm dev`, `pnpm dev:lite` and `spur run`
Phase: P3 · Packages: apps/worker (local entry), apps/api (local adapter set and in-process indexer wiring), apps/cli (`spur run`), root package.json scripts, packages/db (development seed: demo route only) · Depends on: WP-309, WP-301b, WP-312, WP-313
Requirements: REQ-ARC-002, REQ-ARC-005, REQ-CON-010, NFR-13, section 4 "Local topology", section 6 `apps/worker` and `apps/cli`, section 8 run modes (event, manual), section 18 WP-310 minimum; Q-012, Q-247

## Goal
The whole flow runs on a laptop. `pnpm dev` starts the Docker Compose stack and three processes: the API, the worker with its scheduler, and the web console. The worker's `local.ts` builds the adapter set from `SPUR_RUNTIME=local` (S3, SQS and DynamoDB Local through WP-313, OpenSearch fed in-process through WP-312), consumes all four job queues through `JobConsumer`, runs `node-cron` for schedules, and starts the event sources (the `localdir` folder watchers and the `s3` inbox polling twin). `pnpm dev:lite` needs only Postgres: memory tracking store, memory search index, memory queue and a local folder as blob store. A development seed adds one demo route so that a file dropped into the demo inbound folder is received, parsed, translated, enveloped and delivered to the demo outbound folder with no other setup. `spur run` runs a route now, or submits one file, against the local stack.

This is the end of the shortest end-to-end path in P3, and the base the integrator uses for holdout set A (Gate G3).

## Inputs
- Section 4 local topology (compose services and three processes; `pnpm dev:lite`; local tracking adapter hands changes to the indexer in-process); REQ-ARC-002, REQ-ARC-005; REQ-CON-010 root scripts; NFR-13.
- WP-301b `createWorker`; WP-309 run functions and event-source wiring; WP-309b schedules and ingest (used when merged; the demo flow does not need them); WP-312 in-process indexer entry; WP-313 `local` adapter set; WP-002 compose stack and `pnpm stack:*` scripts; WP-005 seed; WP-012 snapshot publish (`publishTenantConfig`) so the seeded config reaches the worker.
- Q-247: memory per script session (about 80 MB at the 64 MB default); the local worker runs process jobs with a bounded concurrency so the process stays within a laptop's memory.
- `apps/cli` (WP-205) argument conventions and exit codes.

## Deliverables
- `apps/worker/src/local.ts`: adapter set by `SPUR_RUNTIME`, `JobConsumer.start(createWorker(...))`, `node-cron` scheduler over the `ScheduleStore`, event sources from the snapshot's channels, the in-process indexer hook, graceful stop on SIGINT and SIGTERM that waits for in-flight batches. Concurrency per queue from Zod-validated environment.
- `apps/api` local wiring: the `local` adapter set from WP-313 and the WP-312 in-process indexer on its tracking adapter, so API actions are indexed too.
- Root scripts `pnpm dev` (stack up, health check, migrate and seed, then API, worker and web) and `pnpm dev:lite` (Postgres only, memory and folder adapters), documented in the root README with ports and the demo folders.
- Development seed: a demo tenant route with a `localdir` inbound leg, a published sample mapping (the section 10 example from `packages/test-fixtures`), a translation rule and a `localdir` outbound leg with merge `none`, followed by a snapshot publish. Seeded only by the dev seed, never by migrations.
- `spur run <routeCode> [--tenant <slug>]` (manual run) and `spur run --file <path> --channel <code>` (submit one file), printing the run id and, with `--wait`, the run's final counts; exit code 0 when the run ends `ok`, 1 when it ends `error`, 2 for usage errors.
- An end-to-end test (`pnpm test:int` in `apps/worker`) that starts the worker against the local stack, drops a file into the demo folder and waits for the outbound file.

## Acceptance criteria
- [ ] AC1 With the stack up, `pnpm dev` processes a file dropped into the demo inbound folder end to end: the outbound file appears in the demo outbound folder, and the inbound file artifact, its document, the outbound document and the outbound file reach `ok` with the right stages (section 18 minimum "`pnpm dev` processes a dropped file end to end").
- [ ] AC2 The same flow works under `pnpm dev:lite` with only Postgres running (section 4 local topology).
- [ ] AC3 `spur run --file` submits a file and, with `--wait`, prints final counts and exits 0; a file that fails parsing makes it exit 1 (section 8 manual).
- [ ] AC4 The artifacts of the dropped file appear in the search index (OpenSearch under `pnpm dev`, memory under `dev:lite`) within 5 seconds (section 4, REQ-SRCH-001 local check).
- [ ] AC5 Stopping the worker mid-run and starting it again completes the run with no duplicate artifacts (REQ-ENG-003, NFR-09).
- [ ] AC6 `SPUR_RUNTIME=local` with a missing service fails at start naming it (REQ-ARC-002).
- [ ] AC7 The local entry calls the same handlers as the Lambda entries (REQ-ARC-005).

## Test plan
- Integration tests in `apps/worker/test/int/` with the compose stack (CI integration job) and a `dev:lite` variant on memory adapters for every PR.
- CLI tests in `apps/cli/test/` for argument parsing and exit codes.

## Out of scope
- Holdout scenarios and `tools/holdout-runner` (WP-314). Persona flows (WP-408 with the integrator at G4).
- AWS deployment (P6).

## Size
About 1,200 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
