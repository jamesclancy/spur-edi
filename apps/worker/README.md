# @spur/worker

The stage handlers of the Lambda entries and, under `src/local`, the local worker process of
`pnpm dev` and `pnpm dev:lite` (section 4 "Local topology").

## Local worker: `startLocalWorker`

`startLocalWorker` (`src/local/start.ts`) builds the adapter set of `SPUR_RUNTIME`, consumes the
job queues, registers each tenant's poll schedules with node-cron, runs the housekeeping
schedules and starts the event sources of the snapshots' channels. A runtime passed in with
`options.runtime` is left open by `stop()`; `stop()` then removes the poll schedules this worker
added to it, including those a sync added before it failed.

### Shared runtime: schedule ids are per tenant and channel

A poll schedule's id is `scheduleIdOf(tenantId, channelId)` (`packages/engine`), whichever worker
registers it. Two workers that serve the same tenant on one shared runtime therefore share that
tenant's schedules: the second start overwrites the first's, and the first `stop()` removes them
for both, so the other worker's channels are no longer polled. Give each tenant to one worker
(`SPUR_WORKER_TENANTS`).
