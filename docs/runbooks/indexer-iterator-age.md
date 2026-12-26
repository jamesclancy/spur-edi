# Search indexing is behind

`spur:alarm-id` = `indexer-iterator-age`. Alarm `spur-<env>-indexer-iterator-age`. Fires when the
indexer's `IteratorAge` passes 60 seconds (REQ-SRCH-001).

## What it means

The newest tracking change the indexer has read is over a minute old: console lists and searches
are stale (NFR-05 asks for under 5 seconds at p99; `IndexLagSeconds` on the dashboard).

## First checks

- Dashboard: `IndexLagSeconds`, "Lambda errors" and "Lambda duration p95" for `indexer`, and the
  OpenSearch panel.
- Logs Insights on `/aws/lambda/spur-<env>-indexer`:
  `fields @timestamp, message, code, tenantId, traceId | filter level = "error" | limit 50`
- `spur-<env>-dlq-messages-indexer-dlq`: batches given up on.

## Likely causes

- OpenSearch is slow, red or refusing writes (`opensearch-cluster-health`).
- The indexer fails on one record and retries it (bisect on error isolates it, then the DLQ).
- A burst of tracking writes larger than the stream batch settings allow.

## Actions

- Restore OpenSearch first; the indexer catches up by itself.
- Raise `indexerStream.batchSize` or the indexer's memory in the config for sustained load.
- After batches went to the DLQ, rebuild the affected tenants' index entries from the table.

## Escalate

When the age passes 24 hours: the stream keeps records for 24 hours, after which a full reindex
is needed.
