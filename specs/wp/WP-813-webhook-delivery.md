# WP-813: Event webhooks: signed delivery, destination policy, retries, delivery log and infrastructure
Phase: P8 · Packages: apps/worker (`webhook` job handler), packages/channels (`destination/webhook.ts` signed POST), packages/graphql (`webhookDeliveries`, `sendTestWebhook`), infra/cdk (queue, DLQ, function, alarm), docs/runbooks · Depends on: WP-812, WP-412, WP-531, WP-602, WP-605
Requirements: REQ-API-016, REQ-SEC-017, REQ-SEC-012, REQ-SEC-011; section 16 alarms and runbooks; CR-092; Q-961; Q-962

## Goal
The `webhook` job POSTs each batch to the subscription's URL, signed with HMAC-SHA256 (both secrets
during a rotation), through the destination policy, with no redirects, a 5-second timeout and a 4 KiB
answer cap. Failures are retried with growing delays for 24 hours. Every attempt is recorded in the
delivery log, which admins read through `webhookDeliveries`. The queue, its DLQ, the function and an
alarm exist in CDK.

## Inputs
WP-812's jobs; `WebhookClient.postJson` and the destination policy (WP-412, WP-531); the SecretStore;
state entries (`sys.webhook.<subscriptionId>`); the CDK job function pattern (WP-602) and alarms
(WP-605).

## Deliverables
1. Signing per Q-962: headers `Spur-Webhook-Id`, `Spur-Webhook-Timestamp`, `Spur-Webhook-Signature`.
2. Handler: load subscription from the snapshot (gone or inactive: drop and log), read URL and secrets,
   POST, classify (2xx delivered; refused by policy: `refused`, not retried; else retry), re-send with
   `attempt + 1` and delay (30 s doubling, at most 900 s) until 24 hours after `firstAttemptAt`, then
   `failed`.
3. Delivery log entries (7-day TTL) and the `webhookDeliveries` resolver (newest first, Relay paging);
   `sendTestWebhook` enqueues one synthetic event marked test.
4. CDK: `webhook` queue and DLQ, worker function with least-privilege IAM, alarms (DLQ message, oldest
   message over 5 minutes) with a runbook.
5. A reference verifier in the test suite that recomputes signatures from Q-962's text.

## Acceptance criteria
- [ ] AC1 A delivery to the HTTP twin carries the three headers; the reference verifier accepts the
  signature; changing one byte of the body or using a timestamp 6 minutes old makes it reject
  (REQ-SEC-017).
- [ ] AC2 During a rotation the header holds two `v1=` values that verify with the old and new secret;
  after the window only the new one.
- [ ] AC3 Destinations in every RFC 6890 range of REQ-SEC-012 are refused at connect time, including a
  name whose DNS answer changes between check and connect, and a 3xx answer is not followed; refused
  deliveries are logged `refused` and not retried (REQ-SEC-012).
- [ ] AC4 A receiver answering 500 sees retries at the documented delays (test clock) and the attempt
  after 24 hours is recorded `failed`; no message reaches the DLQ in normal operation.
- [ ] AC5 A receiver that never answers is cut at 5 seconds; an answer larger than 4 KiB is not read past
  4 KiB; no response body is stored or logged.
- [ ] AC6 `webhookDeliveries` lists attempts newest first with status and outcome, admin only, and
  entries expire after 7 days (TTL set).
- [ ] AC7 A slow receiver does not delay indexing or any other queue (the handler runs only on the
  `webhook` queue).
- [ ] AC8 CDK tests: queue with DLQ and redrive, function role limited to that queue, the snapshot bucket
  read and the tenant secret prefix; both alarms have runbooks.

## Test plan
Handler unit tests with the test clock and a fake client; integration tests against the HTTP twin on
the local stack; destination-policy suite cases; CDK assertions.

## Out of scope
Console (WP-814); holdout twin (WP-837).

## Frozen contracts
None beyond CR-092 (implemented in WP-811 and WP-812).

## Size
About 1,200 to 1,500 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
