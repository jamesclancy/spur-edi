# The queued safety net re-sent items

`spur:alarm-id` = `queued-resent`. Alarm `spur-<env>-queued-resent`. Fires on any `QueuedResent`
above zero (CR-035).

## What it means

Housekeeping found artifacts in the queued state whose job was never sent or was lost, and sent the
jobs again. Processing goes on, so nothing is stuck now, but a job send failed somewhere, which
should not happen.

## First checks

- Logs Insights on `/aws/lambda/spur-<env>-housekeeping`: the `housekeeping.done` line has the
  safety net's counts; `fields @timestamp, message, runId, traceId | filter message like /queued/`
- Logs of the stage that should have sent the job, around the artifacts' creation time, by
  `tenantId`, `runId` and `artifactId`.
- SQS `NumberOfMessagesSent` and SendMessage errors at the time.

## Likely causes

- A function timed out or was killed between writing tracking and sending the job.
- SQS or KMS refused sends for a while (a key policy or permission change).

## Actions

- None for the items: they were re-sent. Check they completed in the console.
- Find and fix why the send was lost if it repeats in later passes.

## Escalate

When it fires on several consecutive passes, or the counts grow.
