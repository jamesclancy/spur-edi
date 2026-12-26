# DynamoDB is throttling the tracking table

`spur:alarm-id` = `dynamodb-throttling`. One alarm for the table and one per index:
`spur-<env>-dynamodb-throttling-<table|gsi1..gsi5>`. Fires on any `ReadThrottleEvents` or
`WriteThrottleEvents` in a period.

## What it means

Requests to `spur-<env>-tracking` were refused for throughput. The table is on-demand, so this means
a sudden jump past its previous peak, or a hot partition.

## First checks

- Dashboard: "DynamoDB consumed capacity" and `WriteUnitsPerDocument` (Q-702); a rise in write
  units per document means a code change broke the write budget (REQ-TRK-002).
- CloudWatch Contributor Insights for the table, if enabled, shows the hot keys.
- Logs Insights on the stage functions: `fields tenantId, runId, stage, code, traceId`
  `| filter code = "THROTTLED" or message = "stage.retry" | stats count() by tenantId`

## Likely causes

- A tenant sending far more than usual at once.
- A hot partition: one run or one tenant writing many items under one key.
- A housekeeping or reindex sweep running during a peak.

## Actions

- Throttled jobs retry and requeue; check `queue-oldest-message` and the DLQs.
- On-demand doubles its capacity within 30 minutes of a new peak. For a planned burst, pre-warm
  with a warm throughput setting on the table.
- A hot key is a code problem: raise it with engineering.

## Escalate

When throttling lasts over 30 minutes, or jobs reach a DLQ.
