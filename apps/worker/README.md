# @spur/worker

The stage handlers of the Lambda entries and, under `src/local`, the local worker process of
`pnpm dev` and `pnpm dev:lite` (section 4 "Local topology").

## Local worker: `startLocalWorker`

`startLocalWorker` (`src/local/start.ts`) builds the adapter set of `SPUR_RUNTIME`, consumes the
job queues, registers each tenant's poll schedules with node-cron, runs the housekeeping
schedules and starts the event sources of the snapshots' channels. A runtime passed in with
`options.runtime` is left open by `stop()`; `stop()` then removes the poll schedules this worker
added to it, including those a sync added before it failed.

The worker checks each tenant's snapshot version every `SPUR_SCHEDULE_SYNC_MS` (default 5000) and
applies schedules that were added, changed or removed. A schedule that fails is logged as
`worker.schedules_failed`, does not stop the others, and is tried again at the next check. Event
sources (folder watches, the S3 inbox) are still read once at start. Under `pnpm dev:lite` the
worker does not see what the API publishes (Q-280), so a change there needs a restart.

### Shared runtime: schedule ids are per tenant and channel

A poll schedule's id is `scheduleIdOf(tenantId, channelId)` (`packages/engine`), whichever worker
registers it. Two workers that serve the same tenant on one shared runtime therefore share that
tenant's schedules: the second start overwrites the first's, and the first `stop()` removes them
for both, so the other worker's channels are no longer polled. Give each tenant to one worker
(`SPUR_WORKER_TENANTS`).
