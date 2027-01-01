# Runbooks

One runbook per alarm of section 16 (WP-605), plus the operational runbooks listed below. Each
alarm in the `spur-<env>-observability` stack carries a `spur:alarm-id` tag, its name starts with
`spur-<env>-<alarm-id>`, and its description names the runbook. `infra/cdk/test/runbooks.test.ts`
fails when an alarm has no runbook here, or when a file here is neither an alarm's runbook nor on
the test's reasoned list of operational runbooks (`NON_ALARM_RUNBOOKS`). An operational runbook
must be linked from the "Operational runbooks" section once it exists.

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
| `mcp-server` | hosted MCP server errors over 5%, route 5xx, throttles; only with `mcp.enabled` (WP-820) | [mcp-server.md](mcp-server.md) |
| `identity-provider-reconcile` | a failed reconcile of tenant SSO providers (WP-810b) | [identity-provider-reconcile.md](identity-provider-reconcile.md) |

Alarms on DLQs, job queue age, OpenSearch health and Aurora capacity treat a missing metric as
missing, and their math fills no gaps (a test checks it): they show INSUFFICIENT_DATA rather than
OK, because their targets report while they exist. An idle DLQ (no message and no call for six hours) stops reporting too, so
INSUFFICIENT_DATA on a DLQ alarm is normal; on the other three it means the target is gone or
misnamed.

## Operational runbooks

Procedures that belong to no alarm, each on the runbook test's reasoned list:

- [deploy.md](deploy.md): the tag-to-staging-to-prod deploy, migrate, and recovering a bad
  release (WP-606).
- [g6-verification.md](g6-verification.md): the G6 checklist, every step that needs a real
  account, with its command, owner, expected result and evidence (WP-608c, Q-690).
- [g7-verification.md](g7-verification.md): the G7 steps a person runs: CI on the release commit,
  staging checks (tenant providers after an auth deploy, set D, hosted MCP, the synchronous
  translate p95), set E, and the P8 review sign-off (WP-838).
- [g8-verification.md](g8-verification.md): the G8 steps a person runs: CI on the gate commit, the
  clean-checkout guide build, the stack journeys and integration suites, the getting-started
  tutorial timed with a person new to Spur, the nightly property run and the accuracy review
  (WP-911).
- [g9-verification.md](g9-verification.md): the G9 steps a person runs on the public landing
  page: CI on the gate commit, the clean-checkout builds, the console journeys, the regenerated
  screenshots, the page served signed out, the keyboard, reduced motion and screen-reader passes,
  clip playback in three browsers and the review table (WP-1005).
- [control-number-gaps.md](control-number-gaps.md): why a merged file that fails with
  `FILE_TOO_LARGE` leaves a gap in a partner's control numbers, and how to close it (WP-715).

Notes that need no procedure stay in `infra/cdk/README.md` ("Operations notes").

## Log queries

Logs are JSON with `level`, `message` and the correlation fields of REQ-CON-008: `tenantId`,
`runId`, `artifactId`, `stage` and `traceId`. Query by those fields and by `code`, never by payload
content, which is never logged. A `traceId` opens the file's trace in X-Ray across every stage.
