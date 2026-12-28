# CR-092: Event webhooks: subscriptions, a webhook queue, signing and a delivery log

Raised by: Planner (P8), from the P8 backlog entry 6 · Date: 2026-12-28 · Status: approved
Frozen contracts: `apps/api/schema.graphql` (subscription types, two queries, five mutations), `packages/ports/src/config.ts` (`CompiledConfig.webhooks`) and `packages/ports/src/queue.ts` (`QueueName` gains `webhook`). `packages/db/schema` does not change: subscriptions live in `tenant.settings` (jsonb), as alert rules do (CR-042). `packages/tracking/src/keys.ts` does not change: the delivery log uses the existing state entry item under a `sys.` namespace (CR-042 open point 7). `packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: WP-811, WP-812, WP-813 and WP-814. Needs CR-088 (`SecretStore.delete`) for deleting and rotating signing secrets.
Spec refs: REQ-API-016 and REQ-SEC-017 (added by the P8 plan); REQ-SEC-003, REQ-SEC-008, REQ-SEC-012; REQ-ARC-006; REQ-ENG-009 (batching); section 8 batching rules; section 16 tenant alert rules; CR-042; Q-961; Q-962

## Problem
A tenant's ERP must poll `artifacts` to learn that an invoice was sent or that its 997 arrived. The
indexer's alert delivery (WP-713) sends unsigned JSON with one retry and is throttled to one
notification per rule per 15 minutes, which is right for alerts and wrong for integration events. There
is no subscription model, no signing, no retry beyond one attempt, no delivery log, and no queue that a
delivery job could use; `QueueName` and `CompiledConfig` are frozen.

## Proposed changes

### 1. `packages/ports/src/config.ts`
```ts
export interface CompiledConfig {
  // ...existing fields
  /** Event webhook subscriptions (REQ-API-016); active ones only, secrets by ref. */
  webhooks: CompiledWebhook[];
}
export interface CompiledWebhook {
  id: string;
  name: string;
  events: Array<'received' | 'translated' | 'sent' | 'acknowledged' | 'failed'>;
  partnerIds?: string[];
  messageTypes?: string[];
  includeTest: boolean;
  /** SecretStore ref holding `url` and the signing secrets. */
  secretRef: string;
}
```
A snapshot published before this change loads with `webhooks: []`.

### 2. `packages/ports/src/queue.ts`
`QueueName` gains `'webhook'`; `isQueueName` and every adapter learn it. Job messages for it are a new
member of the domain `jobMessageSchema` (not frozen): `{ type: 'webhook', tenantId, subscriptionId,
attempt, firstAttemptAt, events: WebhookEvent[] }`, at most 200 events and 200 KB per message.

### 3. `apps/api/schema.graphql`
```graphql
enum WebhookEventType { RECEIVED TRANSLATED SENT ACKNOWLEDGED FAILED }
type WebhookSubscription {
  id: ID!
  name: String!
  events: [WebhookEventType!]!
  partnerIds: [ID!]
  messageTypes: [String!]
  includeTest: Boolean!
  active: Boolean!
  "True when a URL is stored. The URL is never returned."
  urlSet: Boolean!
  "When a rotation is in progress, until when the old secret still signs."
  rotationEndsAt: DateTime
}
type WebhookDelivery {
  id: ID!
  at: DateTime!
  attempt: Int!
  events: Int!
  "HTTP status, or null when no response arrived."
  status: Int
  outcome: String!   # delivered | retrying | failed | refused
  error: String      # typed error code, never a response body
}
input WebhookSubscriptionInput {
  id: ID
  name: String!
  events: [WebhookEventType!]!
  partnerIds: [ID!]
  messageTypes: [String!]
  includeTest: Boolean
  active: Boolean
}
type WebhookSubscriptionPayload { subscription: WebhookSubscription, errors: [UserError!]! }
"The signing secret, shown only in this response (like an API key, REQ-SEC-005)."
type WebhookSecretPayload { subscription: WebhookSubscription, secret: String, errors: [UserError!]! }
extend type Query {
  "Admin."
  webhookSubscriptions: [WebhookSubscription!]!
  "Admin. Newest first; kept 7 days."
  webhookDeliveries(subscriptionId: ID!, first: Int, after: String): WebhookDeliveryConnection!
}
extend type Mutation {
  upsertWebhookSubscription(input: WebhookSubscriptionInput!): WebhookSubscriptionPayload!
  "Stores the URL in the SecretStore; https under runtime aws."
  setWebhookUrl(id: ID!, url: String!): WebhookSubscriptionPayload!
  "Creates a new signing secret; the old one keeps signing for 24 hours."
  rotateWebhookSecret(id: ID!): WebhookSecretPayload!
  "Deletes the subscription and its secrets (CR-088)."
  deleteWebhookSubscription(id: ID!): DeletePayload!
  "Queues one test event to the subscription."
  sendTestWebhook(id: ID!): WebhookSubscriptionPayload!
}
```
All admin only. `WebhookDeliveryConnection` follows REQ-API-002.

### 4. Behaviour (not frozen)
- The indexer derives events from the tracking stream it already reads: `received` (a file artifact
  created inbound), `translated` (a document reaches `translated`), `sent` (an outbound file reaches
  `sent`), `acknowledged` (`ackState` becomes `accepted`, `partial` or `rejected`), `failed` (status
  becomes `error`). It groups each stream batch's events per matching subscription into one message
  per subscription, never one per document.
- The `webhook` job POSTs one JSON body `{ "version": 1, "events": [...] }` per message, signed per
  REQ-SEC-017 (headers `Spur-Webhook-Id`, `Spur-Webhook-Timestamp`, `Spur-Webhook-Signature:
  v1=<hex>[, v1=<hex>]`). A 2xx is delivered. Anything else is retried by sending a new message with
  `attempt + 1` and a delay (30 s, doubling, at most 15 minutes) until 24 hours after the first
  attempt, then recorded `failed`. A destination refused by REQ-SEC-012 is recorded `refused` and not
  retried.
- Delivery log: one state entry per attempt in namespace `sys.webhook.<subscriptionId>`, 7-day TTL.
- Limits: 20 subscriptions per tenant.

## Options
- **A. Subscriptions in the snapshot, a `webhook` queue, state-entry log (this CR).**
- **B. Deliver from the indexer with short retries only, like alerts.** No queue CR, but a slow receiver
  holds up indexing, and an outage longer than a minute loses events.
- **C. Delivery log in PostgreSQL.** Needs a `packages/db/schema` CR and adds write load on Aurora at
  the design volume.

## Recommendation
Option A (Q-961, Q-962).

## Frozen contracts
`apps/api/schema.graphql`, `packages/ports/src/config.ts`, `packages/ports/src/queue.ts`.

## Compatibility
Additive. A handler map keyed by `QueueName` (`JobConsumer.start`) must gain a `webhook` entry; every
in-repo caller is updated in WP-812. Snapshots without `webhooks` load as empty.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Event set.** Suggested: the five above; `discarded` and `overdue` later if asked for.
3. **Retry window and log retention.** Suggested: 24 hours and 7 days.
4. **Signing scheme.** Suggested: as above (Q-962).

## Decision
Approved by the spec owner on 2026-12-28: option A, through Q-961 (queue-based, batched delivery). The open points take the suggested answers above: the five events; 24-hour retries and a 7-day log; the signing scheme of Q-962.
