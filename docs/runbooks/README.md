# Runbooks

One runbook per alarm of section 16 (WP-605). Each alarm in the `spur-<env>-observability` stack
carries a `spur:alarm-id` tag, its name starts with `spur-<env>-<alarm-id>`, and its description
names the runbook. `infra/cdk/test/runbooks.test.ts` fails when an alarm has no runbook here or a
file here belongs to no alarm, so notes that belong to no alarm live in `infra/cdk/README.md`.

Alarms notify the topic `spur-<env>-alarms` (encrypted with the environment key); subscribe email
addresses with `observability.alarmEmails` in `infra/cdk/src/config/<env>.ts`. The dashboard is
`spur-<env>`.

| Alarm id | Fires on | Runbook |
| --- | --- | --- |
| `dlq-messages` | any message in a DLQ | [dlq-messages.md](dlq-messages.md) |
| `queue-oldest-message` | oldest job message over 300 s | [queue-oldest-message.md](queue-oldest-message.md) |
| `error-rate` | errors over 5% in 15 minutes | [error-rate.md](error-rate.md) |
| `channel-poll-failures` | three failed polls in the window | [channel-poll-failures.md](channel-poll-failures.md) |
| `ack-overdue` | any overdue acknowledgement | [ack-overdue.md](ack-overdue.md) |
| `dynamodb-throttling` | throttling on the table or an index | [dynamodb-throttling.md](dynamodb-throttling.md) |
| `indexer-iterator-age` | stream iterator age over 60 s | [indexer-iterator-age.md](indexer-iterator-age.md) |
| `opensearch-cluster-health` | cluster yellow or red | [opensearch-cluster-health.md](opensearch-cluster-health.md) |
| `aurora-capacity-max` | Aurora at its maximum ACU | [aurora-capacity-max.md](aurora-capacity-max.md) |
| `queued-resent` | any `QueuedResent` above zero (CR-035) | [queued-resent.md](queued-resent.md) |
| `eventbridge-delivery-failed` | a rule or schedule delivery given up | [eventbridge-delivery-failed.md](eventbridge-delivery-failed.md) |

## Log queries

Logs are JSON with `level`, `message` and the correlation fields of REQ-CON-008: `tenantId`,
`runId`, `artifactId`, `stage` and `traceId`. Query by those fields and by `code`, never by payload
content, which is never logged. A `traceId` opens the file's trace in X-Ray across every stage.
