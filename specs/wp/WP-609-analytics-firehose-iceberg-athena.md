# WP-609: Analytics: Streams to Firehose to Iceberg tables, Athena workgroup
Phase: P6 · Packages: apps/indexer (new `src/analytics.ts` and `src/analytics-lambda.ts`), packages/adapters-aws (Firehose writer), infra/cdk (analytics stack), docs (sample report query) · Depends on: WP-602, WP-605, WP-312, WP-604b
Requirements: REQ-SEC-003, REQ-SEC-004, REQ-SEC-009, REQ-SEC-011, REQ-TRK-001, REQ-CON-008; section 4 (Analytics: Streams to Firehose to S3, Apache Iceberg, Athena; not run locally); section 7 "Analytics" (tables `artifacts` and `artifact_events`, partitioned by tenant and day); ADR-003; Q-696, Q-697

## Goal
Tracking changes reach long-term analytics. An `analytics` function on the tracking table's stream
(Q-696) maps artifact and event items to rows of the Iceberg tables `artifacts` and `artifact_events`
(partition fields tenant id and day, no payload content) and writes them in batches to a Firehose
stream whose Iceberg destination writes to an analytics bucket and the Glue Data Catalog. An Athena
workgroup with an encrypted results location and a committed sample report query make daily
partitions queryable. Proven offline: unit tests of the record mapping and the Firehose writer
against moto (Q-697), and CDK assertion tests. The query against real data is in the G6 checklist.

## Inputs
- `apps/indexer/src/streams.ts` (stream record decoding, batch failures), `packages/tracking` item codecs (decode items without building keys outside `packages/tracking`, REQ-TRK-001).
- WP-602 (function construct, table stream, IAM helper), WP-601 (KMS key, tags, config).
- Q-696 (path b: a Lambda forwarder), Q-697 (moto for Firehose).

## Deliverables
1. **Record mapping** `apps/indexer/src/analytics.ts`: from a stream record's new image (and the old one for removals), artifact items become `artifacts` rows (the artifact attributes of section 7 without blob contents: ids, tenant, kind, direction, stage, status, editype, message type, partners, references, timestamps, error code) and event items become `artifact_events` rows (artifact id, tenant, time, level, code, message; `data` only when it holds no payload content). Other item kinds are skipped. Each row carries `tenant_id` and `day` (UTC date of the change) and a destination table field for Firehose routing.
2. **Forwarder** `apps/indexer/src/analytics-lambda.ts`: decodes a stream batch, maps it, writes through the Firehose writer in batches within the service limits, retries failed records, and reports batch item failures for records still failing.
3. **Firehose writer** in `packages/adapters-aws`: `PutRecordBatch` with chunking by count and bytes, partial-failure retry with backoff, typed errors; contract tests against moto.
4. **Analytics stack**: analytics bucket (SSE-KMS, TLS-only, versioning per config, lifecycle per config), Glue database `spur_<env>_analytics` and Iceberg tables `artifacts` and `artifact_events` partitioned by `tenant_id` and `day(…)`, a Firehose stream with an Iceberg destination routing by table field, error output prefix, KMS encryption, its own role; the `analytics` function with an event source mapping on the table stream (`ReportBatchItemFailures`, bisect, on-failure DLQ), outside the VPC, allowed only `firehose:PutRecordBatch` on that stream; an Athena workgroup with enforced configuration, results in the analytics bucket encrypted with the key, and a bytes-scanned limit from config.
5. **Sample report**: `docs/analytics/daily-documents-by-partner.sql` (documents per tenant, partner and status for one day, using partition pruning) and a named query in the workgroup with the same text; a short `docs/analytics/README.md`.
6. Alarm on the `analytics` function's on-failure DLQ added to WP-605's set, with a runbook (`docs/runbooks/`), so the WP-605 runbook test stays green.

## Acceptance criteria
- [ ] AC1 Unit test: an artifact item and an event item map to rows of the right table with `tenant_id`, `day` and the listed fields; other item kinds produce no row; no row contains payload bytes, trees or secret values (section 7 Analytics, REQ-SEC-003, REQ-CON-008).
- [ ] AC2 Unit test: the forwarder sends rows in batches within Firehose's per-call count and size limits, retries failed records, and reports only still-failing records as batch item failures.
- [ ] AC3 The Firehose writer passes its contract tests against moto, including a partial failure retried (Q-697).
- [ ] AC4 The Glue tables are Iceberg tables partitioned by tenant and day; the Firehose destination is Iceberg on the analytics bucket, encrypted with the environment key (section 7 Analytics, REQ-SEC-004).
- [ ] AC5 The `analytics` function reads the table stream with `ReportBatchItemFailures` and an on-failure DLQ, runs outside the VPC, and may only call `firehose:PutRecordBatch` on its stream (REQ-SEC-011, Q-696).
- [ ] AC6 The Athena workgroup enforces its configuration with encrypted results in the analytics bucket and a bytes-scanned limit, and contains the sample report as a named query identical to the committed SQL file.
- [ ] AC7 The analytics DLQ has an alarm and a runbook; the WP-605 runbook test passes (section 16).
- [ ] AC8 No file outside `packages/tracking` builds a tracking key (REQ-TRK-001).
- [ ] AC9 Section 18 minimum "daily partitions queryable; sample report": AC4 and AC6 prove the tables, partitioning and query offline; running the sample report on staging data is a G6 checklist step (Q-690).

## Test plan
- `apps/indexer` unit tests with recorded stream record fixtures; `packages/adapters-aws` contract tests on moto under `test:int`; infra assertion tests.

## Out of scope
- Per-tenant analytics export and deletion (REQ-SEC-009 operations beyond retention). Dashboards in the console. Running Athena queries against real data (Q-690, G6 checklist).

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
