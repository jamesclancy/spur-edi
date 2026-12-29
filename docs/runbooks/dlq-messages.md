# A message is in a dead-letter queue

`spur:alarm-id` = `dlq-messages`. One alarm per DLQ: `spur-<env>-dlq-messages-<queue>-dlq` for the
`ingest`, `process`, `flush` and `deliver` job queues, `large` (the large-file path, CR-044),
`webhook` (event webhook deliveries, WP-813), `indexer` and `analytics` (stream batches), `job-ingest` (failed asynchronous invocations) and
`inbound-events` (events EventBridge could not deliver to `job-ingest`). Fires on any visible
message (`ApproximateNumberOfMessagesVisible` > 0). A missing metric is treated as missing: SQS
stops reporting a queue after six idle hours, so an empty DLQ shows INSUFFICIENT_DATA, and the
first message makes it report and fire.

## What it means

Work was given up on after its retries: a job received five times, a `large` message whose
Fargate task could not be started five times, an indexer or analytics batch past its retry limit,
a pushed file whose receive failed three times, or an inbox or AS2 event EventBridge could not
deliver for 24 hours. Nothing is lost while the message sits in the DLQ (14 days), but it is not
being processed.

## First checks

- Dashboard `spur-<env>`: "DLQ messages", "Queue age", "Lambda errors" and "Lambda throttles".
- Look at one message without removing it (`aws sqs receive-message --visibility-timeout 0`). Job
  messages carry `tenantId`, `runId`, `artifactId`, `stage` and `traceparent`; never paste message
  bodies into tickets.
- Logs Insights on `/aws/lambda/spur-<env>-<function>` (the queue's consumer):
  `fields @timestamp, message, code, tenantId, runId, artifactId, stage, traceId`
  `| filter level = "error" | sort @timestamp desc | limit 50`
- Follow one `traceId` in X-Ray to see which stage failed.

## Likely causes

- A deploy broke a handler (all messages, every tenant, from one time on).
- A dependency was unavailable for longer than the retries: Aurora, OpenSearch, a partner server.
- One poison message (one tenant, one artifact, the same `code` each time).
- `analytics`: Firehose throttled or unavailable, the stream or its key policy changed, or the
  function's role lost `firehose:PutRecordBatch`. Its log lines carry `errorCodes` and counts.
- `job-ingest`: an inbox key that does not decode (Q-769), or a tracking or S3 permission error.
- `inbound-events`: `job-ingest` throttled or deleted, or its resource policy changed.
- `large`: the EventBridge Pipe `spur-<env>-large` could not start the task. The Pipe deletes a
  message once `RunTask` succeeds, so a message here never ran: Fargate capacity or ENI limits in
  the channel subnets, the task definition or image missing (a failed deploy), or the Pipe role
  `spur-<env>-large-pipe` lost `ecs:RunTask` or `iam:PassRole`. A task that started and then failed
  never reaches this DLQ: the queued sweep retries its file, up to the attempt limit (CR-048).

- `webhook`: a receiver that fails never sends a job here. Each failed attempt is recorded in the
  delivery log and sent again as a new message with a delay, for 24 hours, then recorded `failed`
  (CR-092). A message here means `job-webhook` itself kept failing on it: the config snapshot,
  Secrets Manager, the tracking table or the `webhook` queue was unavailable, or its role lost a
  grant. Its log lines are `webhook.job_failed` with `subscriptionId` and `errorCode`; they never
  carry the URL, a secret or the events.

## Actions

- Fix the cause first (roll back, restore the dependency), then redrive:
  `aws sqs start-message-move-task --source-arn <dlq-arn>` moves messages back to the source queue
  for job queues. Jobs are idempotent (NFR-09), so a redrive does not duplicate artifacts.
- `large`: check the Pipe in the EventBridge console (state and last error) and ECS stopped
  tasks of cluster `spur-<env>-large` (`aws ecs list-tasks --desired-status STOPPED`); task logs are
  in `/aws/ecs/spur-<env>-large`, filtered on `artifactId` or `traceId`. Once fixed, redrive
  `spur-<env>-large-dlq` with `start-message-move-task`; a task that finds the job already done
  takes no lease and exits 0 (REQ-ENG-003).
- `indexer-dlq`: the messages describe stream shard ranges, not records, and cannot be redriven to
  a stream. Rebuild the affected tenants' index entries from the tracking table instead.
- `analytics-dlq`: also shard ranges, which cannot be redriven. The analytics tables miss those
  changes, and no replay tool exists yet: once the cause is fixed, record the gap (the time range
  in the message) for report readers. Records Firehose itself could not write to Iceberg are under `errors/` in
  `spur-<env>-analytics` (see `docs/analytics/README.md`).
- `job-ingest-dlq` and `inbound-events-dlq`: the messages are the original events. Invoke
  `spur-<env>-job-ingest` with each event's payload (`aws lambda invoke`), then delete it; a
  repeated receive is a duplicate and is skipped (REQ-CH-003).
- `webhook-dlq`: once fixed, redrive with `start-message-move-task`. Receivers drop repeats by
  event id (at-least-once delivery), so a redriven job may be delivered twice. A job older than 24
  hours is tried once more and then recorded `failed`.
- A poison message: retry the artifact from the console (`retryArtifacts`) once fixed, or delete the
  message and record why.

## Escalate

To the engineering on-call when the DLQ keeps filling after a rollback, when more than one tenant
is affected, or when messages are older than 7 days (half the DLQ retention).
