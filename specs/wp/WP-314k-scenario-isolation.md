# WP-314k: Holdout runner: per-scenario queues, API and worker on the local target
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314f, WP-405c, WP-313b
Requirements: CR-037 section 4 and decision point 4 (as approved); REQ-ARC-005, REQ-API-010; section 4 "Local topology"; section 17 "Holdout scenarios" ("Scenarios of one set may run in parallel; scenarios never share a tenant"); Q-287 point 1

> **Blocked until CR-037 is approved.** Build to CR-037 as approved. If decision point 4 is decided for another isolation model, this package is re-planned.

## Goal
Scenarios on the local target no longer interfere through the stack's shared job queues. Each scenario gets its own queue set, its own in-process API instance and its own worker, built from the same code as `pnpm dev` (REQ-ARC-005); its drops, operator actions and jobs reach only its own worker, so parallel scenarios cannot take each other's jobs, and a later fault or clock step in one scenario reaches no other. `exclusive: true` runs a scenario alone.

## Inputs
- CR-037 section 4 and decision point 4.
- `tools/holdout-runner/src/local/target.ts`, `src/local/worker.ts` (`localWorkerStarter`, `startLocalWorker` with `SPUR_WORKER_TENANTS`), `src/local/env.ts`.
- `apps/api/src/wiring.ts` (`startLocalApi`, `buildApi`, `createInboundHandler`) and `apps/api/src/node-adapter.ts`: how a local API server is built in process.
- `packages/adapters-aws/src/local-stack.ts`: `SPUR_SQS_INGEST_URL`, `SPUR_SQS_PROCESS_URL`, `SPUR_SQS_FLUSH_URL`, `SPUR_SQS_DELIVER_URL`, `localQueueUrls`, and the bootstrap that creates absent queues.
- WP-313b (planned in PR #249): one tracking store per local process, which this package relies on when it builds several runtimes in one process.

## Deliverables
- Per scenario, the local target:
  1. derives a queue set `spur-holdout-<token>-<queue>` (the CR-037 `{scenario}` token) and an environment with those four queue URLs;
  2. starts an API instance in process on a free loopback port with that environment, and uses it for the scenario's GraphQL calls (tenant setup stays as today) and its `http-in` drops;
  3. starts the scenario's worker with the same environment in a child Node process, from a small entry script of the runner (`src/local/worker-child.ts`) that calls `startLocalWorker` and answers the runner over IPC (artifact reads, stop), so WP-314n can kill it as a crash would and WP-314o can move its clock;
  4. on close, stops both, then deletes the four queues.
- The runner needs the compose stack and migrations, not a running `pnpm dev`; the README and the CLI's environment check say so. `SPUR_HOLDOUT_API_URL` is no longer needed for the local target and is ignored with a note in the README.
- `exclusive: true`: the scenario starts only when no other scenario runs, and no other starts while it runs.
- `@spur/api` moves from a dev dependency to a dependency of the runner (a workspace package, no new third-party dependency).
- A memory guard: `--concurrency` above what the machine can hold is not detected automatically; the README gives the measured cost per running scenario.

## Acceptance criteria
- [ ] AC1 Two synthetic scenarios run in parallel on the same bundle with bound folders: each scenario's jobs are consumed only by its own worker, shown by the worker logs' tenant ids, and both pass (CR-037 section 4, integration tag).
- [ ] AC2 With a `pnpm dev` worker running on the default queues, a scenario's jobs never reach it (no log line of that worker names the scenario's tenant).
- [ ] AC3 An `http-in` drop goes to the scenario's own API instance, and its ingest job to the scenario's queue.
- [ ] AC4 After a run, no `spur-holdout-*` queue and no worker child process remains, also after a scenario that failed its setup or a runner interrupted with Ctrl-C.
- [ ] AC5 An `exclusive` scenario never overlaps another scenario of the run, with `--concurrency 4`.
- [ ] AC6 Format 1 scenarios keep their results; the runner's report does not change.

## Test plan
- Unit tests for queue naming, start and stop order, and the exclusive scheduler with fakes.
- Integration tests (integration tag) on the compose stack.

## Out of scope
- Isolating the compose services themselves (tenants and bindings do that).
- The AWS target (G6).

## Size
About 700 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
