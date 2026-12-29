# A job queue is falling behind

`spur:alarm-id` = `queue-oldest-message`. One alarm per job queue:
`spur-<env>-queue-oldest-message-<ingest|process|flush|deliver|webhook>`. Fires when SQS's
`ApproximateAgeOfOldestMessage` is over 300 seconds (section 16, Q-702).

## What it means

Jobs wait more than five minutes before a consumer takes them, so files are late (NFR-03 allows a
p95 of 30 seconds from receive to sent).

## First checks

- Dashboard: "Queue age", "Lambda throttles", "Lambda duration p95", `StageDurationMs`.
- `poll-channel` (ingest) and `job-deliver` (deliver) have reserved concurrency; check
  `ConcurrentExecutions` against it.
- Logs Insights on the consumer: `fields @timestamp, message, code, tenantId, runId, stage, traceId`
  `| filter message in ["stage.retry", "stage.requeued", "deliver.retry"] | stats count() by tenantId`

## Likely causes

- A burst larger than the consumer's concurrency (one tenant sending a large batch).
- Slow dependencies: partner servers (deliver), Aurora or DynamoDB throttling (process).
- Requeue loops: jobs delayed on purpose (schedules, merge windows) are not failures; an old
  message on `flush` during a long merge window is expected.

- `webhook` (WP-813): `job-webhook` has reserved concurrency (`webhook` in the functions config)
  and waits up to 5 seconds per receiver, so many slow or silent receivers fill it. Retries are
  sent with a delay of up to 15 minutes; check whether old messages are such retries before
  scaling. Logs Insights on `/aws/lambda/spur-<env>-job-webhook`:
  `fields @timestamp, message, tenantId, subscriptionId, errorCode, status`
  `| filter message in ["webhook.retrying", "webhook.failed"] | stats count() by subscriptionId`
  A late webhook never delays documents: no other queue waits on this one.

## Actions

- Raise `reservedConcurrency` of `pollChannel` or `deliver` in `infra/cdk/src/config/<env>.ts` and
  deploy, when partners can take it.
- If one tenant floods the queue, coordinate with them; nothing is lost while jobs wait.
- `webhook`: raise `webhook.reservedConcurrency`, or ask the tenant to fix or deactivate a
  subscription whose receiver keeps timing out (console, `/admin/webhooks`).
- Fix throttling first if `dynamodb-throttling` or `aurora-capacity-max` is also firing.

## Escalate

When the age keeps rising for 30 minutes after scaling, or messages near the DLQ (five receives).
