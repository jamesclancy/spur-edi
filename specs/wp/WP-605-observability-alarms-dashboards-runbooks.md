# WP-605: Observability: alarms, dashboards, tracing and runbooks
Phase: P6 · Packages: infra/cdk, docs/runbooks (new) · Depends on: WP-602, WP-602b, WP-602c, WP-603
Requirements: NFR-05, NFR-07, NFR-11, REQ-SRCH-001, REQ-CH-011, REQ-CON-008; section 16 "Observability" (metrics in namespace `Spur`, traces, the alarm list, a runbook for every alarm); CR-035 (`QueuedResent` alarm); CR-036 (no new alarm); Q-700, Q-702

## Goal
Every alarm section 16 lists exists in the observability stack for each environment, notifies an
operator topic, and has a runbook in `docs/runbooks/` that a test ties to it by name. A dashboard
per environment shows the section 16 metrics, queue ages, Lambda errors and durations, DynamoDB,
OpenSearch and Aurora health. Functions emit traces to X-Ray through the ADOT layer so one inbound
file is one trace across stages (the `traceparent` already travels in job messages). Log groups have
retention. Proven offline by assertion tests and the runbook test.

## Inputs
- Section 16 alarm list: any DLQ message; oldest queue message over 5 minutes; error rate over 5% in 15 minutes; three failed polls on a channel; overdue acknowledgements; DynamoDB throttling; Streams iterator age over 60 seconds; OpenSearch cluster health not green; Aurora capacity at maximum; any `QueuedResent` above zero.
- Metrics the code emits as EMF in namespace `Spur` (`packages/engine/src/metrics.ts`): `FilesReceived`, `DocumentsParsed`, `DocumentsTranslated`, `FilesSent`, `Errors`, `AckOverdue`, `StageDurationMs`, `MappingDurationMs`, `ChannelPollFailures`, `IndexLagSeconds`, `QueuedResent`; Q-702 for `QueueAgeSeconds` and `WriteUnitsPerDocument`.
- WP-602, WP-602b, WP-602c, WP-603 outputs (queues, DLQs, functions, table, stream mapping, domain, cluster, distributions).

## Deliverables
1. **Alarm topic**: an SNS topic per environment encrypted with the environment key; subscriptions from config (email addresses or none).
2. **Alarms** (thresholds from section 16, periods from config where the spec gives none):
   - one per DLQ (job queues, indexer and `job-ingest` on-failure queues): visible messages > 0;
   - one per job queue: `ApproximateAgeOfOldestMessage` > 300 s (Q-702);
   - error rate: `Errors` / (`FilesReceived` + `DocumentsParsed`) over 5% in 15 minutes, as a metric-math alarm (the builder documents the formula in its runbook);
   - channel polls: `ChannelPollFailures` reaching 3 for any channel within the evaluation window (REQ-CH-011);
   - `AckOverdue` > 0;
   - DynamoDB throttled requests > 0 on the table and its indexes;
   - indexer `IteratorAge` > 60 s (REQ-SRCH-001);
   - OpenSearch `ClusterStatus.yellow` or `ClusterStatus.red` ≥ 1;
   - Aurora `ServerlessDatabaseCapacity` at the configured maximum ACU;
   - `QueuedResent` > 0 (CR-035).
3. **Dashboard** per environment: the emitted `Spur` metrics, queue ages, Lambda errors, throttles, durations and `Init Duration` of `api` (NFR-11), `IndexLagSeconds` (NFR-05), DynamoDB consumed capacity and `WriteUnitsPerDocument` as metric math (Q-702), OpenSearch and Aurora health.
4. **Tracing**: active tracing and the ADOT Lambda layer on every function, with the layer version from config; IAM for X-Ray writes.
5. **Log retention** from config on every function log group, and no log subscription that ships payloads anywhere.
6. **Runbooks**: `docs/runbooks/<alarm-id>.md` for every alarm: what it means, first checks (named metrics and log queries using the correlation fields of REQ-CON-008), likely causes, actions (retry, redrive, scale), and when to escalate. A `docs/runbooks/README.md` index.
7. **Runbook test**: synthesizes the stack, lists every alarm by a stable `spur:alarm-id` tag or name, and fails if a runbook file is missing or a runbook names no alarm that exists.

## Acceptance criteria
- [ ] AC1 Each alarm in section 16's list exists for each environment with the stated threshold, and each sends to the environment's alarm topic (section 16).
- [ ] AC2 Every DLQ, including the indexer's and `job-ingest`'s on-failure queues, has an alarm on any visible message (section 4, section 16).
- [ ] AC3 The `QueuedResent` alarm fires on any value above zero (CR-035).
- [ ] AC4 Every alarm has a runbook in `docs/runbooks/`, and every runbook belongs to an alarm; the test fails when either side is missing (section 16).
- [ ] AC5 Every function has active tracing and the ADOT layer; log groups have the configured retention (section 16 traces).
- [ ] AC6 The dashboard contains a widget for each emitted section 16 metric, queue age per queue, `api` init duration and `WriteUnitsPerDocument` as metric math (Q-702, NFR-11, NFR-05).
- [ ] AC7 The alarm topic is encrypted with the environment key and its access policy names no wildcard principal (REQ-SEC-011).

## Test plan
- Assertion tests per environment; the runbook test; a test that the error-rate expression references only metrics the code emits.

## Out of scope
- Tenant alert rules (Q-700, decided: P7 backlog). New application metrics (Q-702). Cost reporting and budget alarms (WP-608c). Deploying (Q-690).

## Size
About 900 to 1,300 changed lines including runbooks.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
