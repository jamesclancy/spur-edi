# 16. Non-functional requirements and operations

Targets are sized for 10 million documents a day (about 115 a second on average) with peaks of 1,000 a second. Each target has a named verification. All figures are design targets to confirm in Phase 6, not measured values.

| Id | Requirement | Target | Verified by |
| --- | --- | --- | --- |
| NFR-01 | Sustained throughput | 10 million documents a day | 24-hour k6 run in staging at design rate |
| NFR-02 | Peak intake | 1,000 documents a second for 15 minutes, no loss, no DLQ messages | Load generator burst test |
| NFR-03 | End-to-end latency | p95 under 30 seconds from receive to sent at design rate (files up to 1 MB, merge `none`, excluding schedule wait); p99 under 120 seconds at peak | Holdout set D and load test timing |
| NFR-04 | Console queries | p95 under 500 ms for filtered lists and searches over 90 days of data (about 900 million documents) | Load test against a seeded index |
| NFR-05 | Index freshness | p99 under 5 seconds from tracking write to searchable | `IndexLagSeconds` metric |
| NFR-06 | File size | Up to 50 MB per file in v1, configurable cap | Integration test at cap and cap plus one byte |
| NFR-07 | Availability | API and processing 99.9% monthly; no single-AZ dependency | CloudWatch SLOs |
| NFR-08 | Durability | Inbound bytes in S3 before the sender is acknowledged or the remote file is removed | Chaos test: kill ingest mid-flight |
| NFR-09 | Processing semantics | No duplicate artifacts under repeated job delivery; write budget REQ-TRK-002 held | Fault-injecting queue test and write-count test |
| NFR-10 | Unit cost | Infrastructure cost per million documents reported daily; budget fixed at G6 from the load test, then alarmed | Cost and Usage Report with cost allocation tags |
| NFR-11 | Cold start | API Lambda p95 cold start under 1.5 seconds | CloudWatch Init Duration |
| NFR-12 | Recovery | Point-in-time recovery for DynamoDB and Aurora, 35 days in prod; S3 versioning on payloads | Quarterly restore drill |
| NFR-13 | Developer setup | Clean clone to working console in under 10 minutes; all e2e tests offline | Timed in CI on a fresh runner |

## Observability

- Logs: JSON through Powertools Logger, with the correlation fields in REQ-CON-008. Payload content is never logged.
- Metrics (EMF, namespace `Spur`): FilesReceived, DocumentsParsed, DocumentsTranslated, FilesSent, Errors by code, AckOverdue, StageDurationMs, MappingDurationMs, QueueAgeSeconds, ChannelPollFailures, IndexLagSeconds, WriteUnitsPerDocument, QueuedResent.
- Traces: OpenTelemetry; `traceparent` travels in every job message, so one inbound file is one trace across stages.
- Alarms: any DLQ message, oldest queue message over 5 minutes, error rate over 5% in 15 minutes, three failed polls on a channel, overdue acknowledgements, DynamoDB throttling, Streams iterator age over 60 seconds, OpenSearch cluster health not green, Aurora capacity at maximum, any item re-sent by the queued safety net (`QueuedResent` above zero).
- Tenant alert rules: email or webhook (for example Slack) on chosen error codes, partners or overdue acknowledgements.
- A runbook in `docs/runbooks/` for every alarm.

## Operations

- Environments: local per developer; test, staging and prod in separate AWS accounts.
- CI/CD: GitHub Actions. PR checks per section 17. Main deploys to test. A release tag deploys to staging, then prod after manual approval.
- Migrations run in a `migrate` Lambda before new code is switched in, following expand-then-contract (REQ-DB-005).
- Config promotion: export a bundle from test, preview the diff in prod, apply with the diff hash. Secrets are placeholders in bundles and must exist in the target environment.
- Housekeeping runs daily for retention checks across S3, DynamoDB TTL and index lifecycle, and every 15 minutes for overdue acknowledgements, expired leases and lost job sends.
