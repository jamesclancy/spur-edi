# Analytics

Tracking changes reach long-term analytics (WP-609, section 7, Q-696). The `analytics` function
reads the tracking table's stream and writes one row per artifact change and per event to the Data
Firehose stream `spur-<env>-analytics`. Firehose writes the rows to the Apache Iceberg tables
`artifacts` and `artifact_events` in the Glue database `spur_<env>_analytics`, on the bucket
`spur-<env>-analytics` under `warehouse/`. Both tables are partitioned by `tenant_id` and
`day(changed_at)`; each row also carries its UTC `day`.

Rows hold ids, states, partners, references, codes and times. They never hold payload bytes,
trees, file names, error or script text, or secret values. Event `data` keeps only an allow-list
of known keys with short scalar values. `message` is kept only for `info` events whose code has
fixed engine text (`SENT`, `MERGED`, `DISCARDED` and the like). It is empty for every other event,
because error, warn and `SKIPPED` messages can copy error, script or document text (Q-850).

The tables are append-only histories: an artifact has one row per change, and a stream batch that
is delivered again can repeat a row. Reports take each artifact's highest `version`, and
deduplicate `artifact_events` rows by `(artifact_id, seq)`, for example
`SELECT DISTINCT` or `row_number() OVER (PARTITION BY artifact_id, seq)`.

## Querying

Use the Athena workgroup `spur-<env>-analytics`. It enforces its settings: results go to
`athena-results/` in the analytics bucket, encrypted with the environment key, and a query that
scans more than the environment's limit (`analytics.bytesScannedCutoffBytes`) is cancelled.

Always filter on a `changed_at` range (and, for one tenant, on `tenant_id`), so Athena reads only
the partitions it needs.

## Sample report

[`daily-documents-by-partner.sql`](daily-documents-by-partner.sql) counts documents per tenant,
partner and status for one day. The workgroup holds the same text as the named query
`daily-documents-by-partner`; a CDK test keeps them identical. Running it on staging data is a step
of the G6 checklist (Q-690).

## Failures

Records Firehose cannot deliver to a table go to `errors/<table>/` in the bucket. Stream batches
the function gives up on go to `spur-<env>-analytics-dlq`; see the `dlq-messages` runbook.
