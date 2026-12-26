# WP-713: Tenant alert evaluation in the indexer and delivery by email and webhook (CR-042)
Phase: P7 · Packages: apps/indexer (rule evaluation, throttle, senders), packages/engine (`metrics.ts` `AlertDeliveryFailures`; refuse script state writes to `sys.` namespaces if CR-042 open point 7 is approved), packages/channels (destination policy and an HTTPS client for webhooks, exported helper only), packages/adapters-aws (AWS secret store mapping for `alert/` refs), infra/cdk (indexer role: SES, alert webhook secrets; API role write on the alert secret prefix) · Depends on: WP-712, WP-312, WP-604, WP-604b, WP-602, WP-531
Requirements: section 16 "Observability" (tenant alert rules, metrics); section 4 (indexer in process and on Streams; `Mailer`, `SecretStore`, `ConfigSnapshots`); REQ-SEC-012, REQ-ACK-004, REQ-ST-001, REQ-CON-008; CR-042; Q-700; Q-805; Q-806

## Goal
The indexer evaluates each tenant's alert rules on the tracking changes it already receives, locally
in process and in AWS from Streams, and notifies at most once per rule per 15 minutes through the
`Mailer` port or a webhook sent under the destination policy, as CR-042 is approved. A failed delivery
is logged and counted and never fails the indexer batch. Notifications carry no payload content.

## Inputs
- CR-042 as approved; `apps/indexer` (the shared indexer function); `TrackingStore.putState` with expected version; `Mailer`; `destinationPolicyFor`; WP-712's snapshot field.
- The spec owner's decisions on Q-805 (a missing or empty webhook secret means no webhook) and Q-806 (alert webhook secrets on AWS), both of 2026-12-26.

## Deliverables
1. Matching of status changes to `error` and `ackState` changes to `overdue` against the snapshot's rules (AND of conditions).
2. Throttle by conditional `putState` in `sys.alerts` per rule and window.
3. Email and webhook senders with the CR-042 body, timeout, `https`-only under `aws`, no redirects, one retry.
4. Log line `alert.delivery_failed` (rule name and error code only) and metric `AlertDeliveryFailures`.
5. The AWS secret store maps `alert/` refs to its alert prefix (for example `spur/<env>/alerts/…`) (Q-806).
6. Indexer and API role grants in CDK; the script state guard of CR-042 open point 7 when approved.

## Acceptance criteria
- [ ] AC1 A change moving an artifact to `error` with code `PARSE_SYNTAX` for partner P triggers a rule on `[PARSE_SYNTAX]` and partner P, and not a rule on `[PARSE_SYNTAX]` and partner Q (CR-042 open point 2).
- [ ] AC2 An `ackState` change to `overdue` triggers an `ackOverdue` rule (REQ-ACK-004).
- [ ] AC3 100 matching changes within 15 minutes give one notification per rule; two indexer instances racing on the same window send one (conditional state write).
- [ ] AC4 Email: Mailpit receives one message with rule, artifact id, error code, partner, time and console link, and no payload content (REQ-CON-008).
- [ ] AC5 Webhook: the partner simulator receives the CR-042 JSON body; a URL that resolves to a private address under `aws` is refused and logged, not sent (REQ-SEC-012).
- [ ] AC6 A webhook that times out or answers 500 is retried once, then logged and counted; the indexer batch still succeeds and the index is updated.
- [ ] AC7 A tenant without rules adds no state writes and no snapshot reads beyond the indexer's existing ones (performance guard test counting port calls).
- [ ] AC8 CDK assertion: the indexer role can send email and read only the alert webhook secret prefix.
- [ ] AC9 The AWS secret store maps `alert/` refs to the alert prefix (for example `spur/<env>/alerts/…`); a contract test against the `SecretStore` port pins the mapping (Q-806).
- [ ] AC10 Literal grant tests pin the API role to write and the indexer role to read on the alert secret prefix only, with no wider resource (Q-806).
- [ ] AC11 The indexer refuses an alert secret ref whose tenant segment is not the snapshot's tenant and sends nothing for it (Q-806).
- [ ] AC12 A rule whose webhook secret is missing or empty means "no webhook": none is sent (Q-805).
- [ ] AC13 Webhook delivery applies the destination policy to the address it connects to, not only to an earlier lookup, so a host that resolves to a public address at check time and a private one at connect time is refused under `aws` (DNS rebinding, REQ-SEC-012).

## Test plan
Indexer unit tests with memory adapters; local-stack integration test with Mailpit and the partner simulator; CDK assertions.

## Out of scope
Digests or configurable windows. Alerting on other events. Alerts in the console UI.

## Size
About 900 to 1,300 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
