# EventBridge could not deliver events

`spur:alarm-id` = `eventbridge-delivery-failed`. Alarm `spur-<env>-eventbridge-delivery-failed`.
Fires on any `FailedInvocations` of the rules `spur-<env>-inbox-object-created`,
`spur-<env>-transfer-as2-events` (only in an environment with a Transfer Family server, WP-844)
and `spur-<env>-auth-stack-updated` (WP-810b), or any
`InvocationDroppedCount` of Scheduler in the groups `spur-<env>-polls` (poll ticks to the ingest
queue) and `default` (housekeeping, and the `spur-<env>-identity-provider-reconcile` backstop).

## What it means

A rule's target (`job-ingest`) refused or failed an invocation, or a schedule gave up after its
retries. Rule events go to `spur-<env>-inbound-events-dlq` after 24 hours of retries; dropped poll
ticks and housekeeping runs are not kept, but the next tick repeats the work. The auth-stack rule
retries for an hour and keeps nothing; the 15-minute reconcile schedule repeats its work, so a lost
event costs at most about 15 minutes of tenant SSO after an auth-stack deploy (SPEC-Q-1083).

## First checks

- `FailedInvocations` and `InvocationsSentToDlq` by rule; `TargetErrorCount` and
  `InvocationDroppedCount` by schedule group (`AWS/Scheduler`).
- `job-ingest` throttles and errors on the dashboard; its logs:
  `fields @timestamp, message, code, tenantId, runId, traceId | filter level = "error"`
- For poll schedules: the poll scheduler role `spur-<env>-poll-scheduler` and the ingest queue's
  key permissions.

## Likely causes

- `job-ingest` or `provider-reconcile` throttled (account concurrency) or failing synchronously.
- A permission change: the scheduler role, the queue policy or the key policy.
- A schedule whose target was deleted or renamed.

## Actions

- Fix the permission or the throttling; then handle `inbound-events-dlq` as in `dlq-messages.md`.
- Missed polls: run the channel manually from the console, or wait for the next tick.
- A missed reconcile after an auth-stack deploy: run it by hand as in
  `identity-provider-reconcile.md`, or wait for the next scheduled run.

## Escalate

When it keeps firing after a fix, or pushed files are missing for several tenants.
