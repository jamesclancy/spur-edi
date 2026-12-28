# WP-811: Event webhooks: subscriptions, URLs, signing secrets and snapshot (CR-092)
Phase: P8 · Packages: packages/domain (`webhookSubscriptionSchema` in tenant settings, event types), packages/ports (`config.ts` `CompiledConfig.webhooks`), packages/config-compiler, packages/graphql (resolvers, emitted SDL, mock), apps/api (`schema.graphql`) · Depends on: WP-802, WP-712, WP-012, WP-505
Requirements: REQ-API-016, REQ-SEC-017, REQ-SEC-003, REQ-SEC-005, REQ-SEC-008, REQ-ARC-006; section 15 role matrix (webhook row); CR-092; Q-961; Q-962; P8 backlog entry 6

## Goal
Admins create, edit, deactivate and delete webhook subscriptions, store a URL (write-only), and create
or rotate a signing secret that is shown once. Subscriptions are in the config snapshot, so the indexer
can match events without reading Aurora. Delivery is WP-812 and WP-813.

## Inputs
CR-092 as approved; the alert rules implementation (WP-712) as the pattern: `tenant.settings`, a
SecretStore ref per rule, snapshot publish; `SecretStore.delete` (WP-802).

## Deliverables
1. Domain schema for subscriptions in `tenant.settings` (at most 20; events non-empty; partner ids and
   message types optional).
2. Snapshot compile of active subscriptions; loader default `[]`.
3. Resolvers: `webhookSubscriptions`, `upsertWebhookSubscription`, `setWebhookUrl` (https under
   `aws`, REQ-SEC-012 checked again at connect time by WP-813), `rotateWebhookSecret` (32 random bytes;
   old secret kept with an end time 24 hours ahead), `deleteWebhookSubscription` (deletes the secret).
   `webhookDeliveries` and `sendTestWebhook` are declared here and implemented in WP-813.
4. Audit entries without URL or secret.

## Acceptance criteria
- [ ] AC1 `upsertWebhookSubscription` validates and stores a subscription and publishes a snapshot whose
  `webhooks` hold it with a `secretRef` and no URL or secret (REQ-ARC-006, REQ-SEC-003).
- [ ] AC2 `setWebhookUrl` stores the URL in the SecretStore; queries show `urlSet: true`; no query,
  audit entry, log line or bundle contains the URL. A non-https URL under `aws` is refused.
- [ ] AC3 `rotateWebhookSecret` returns a new 43-character secret once; afterwards no query returns it;
  `rotationEndsAt` is 24 hours ahead; a second rotation during the window replaces the newest secret
  and keeps the oldest valid one until its end.
- [ ] AC4 `deleteWebhookSubscription` removes the subscription and calls `SecretStore.delete` for its ref.
- [ ] AC5 Admin only; the 21st subscription is refused with a `UserError`; cross-tenant tests for every
  field (REQ-SEC-001).
- [ ] AC6 A snapshot published before this package loads with empty `webhooks`.

## Test plan
Resolver tests through the API harness; config-compiler tests; domain schema tests.

## Out of scope
Event derivation (WP-812), delivery and the delivery log (WP-813), console (WP-814).

## Frozen contracts
`apps/api/schema.graphql` and `packages/ports/src/config.ts` through CR-092.

## Size
About 1,000 to 1,300 changed lines, not counting the emitted SDL.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
