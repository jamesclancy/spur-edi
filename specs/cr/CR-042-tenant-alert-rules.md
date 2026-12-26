# CR-042: Tenant alert rules: an API to set them, and delivery by email and webhook

Raised by: Planner (P7), from Q-700 and the P7 backlog entry of 2026-12-25 (P6 plan, #325) · Date: 2026-12-26 · Status: approved
Frozen contracts: `apps/api/schema.graphql` (alert rule types, one query, two mutations) and `packages/ports/src/config.ts` (`CompiledConfig.alertRules`). `packages/db/schema` does not change (`tenant.settings` is jsonb and `alertRuleSchema` already lives in `packages/domain`, not frozen). `packages/tracking/src/keys.ts` does not change (the throttle uses the existing state entry item, REQ-ST-001). `packages/grammar/schema` and `packages/mapping-sdk/index.d.ts` do not change.
Blocks: WP-712 (alert rules API and snapshot) and WP-713 (alert evaluation and delivery), which start only after this CR is approved.
Spec refs: section 16 "Observability" ("Tenant alert rules: email or webhook (for example Slack) on chosen error codes, partners or overdue acknowledgements"); section 4 (indexer, `Mailer`, `SecretStore`, `ConfigSnapshots`, REQ-ARC-006); section 7 (`tenant.settings`, state entry item); section 13; section 15 (role matrix, REQ-SEC-003, REQ-SEC-008, REQ-SEC-012); REQ-CH-004; REQ-ACK-004; Q-700; WP-605 "Out of scope"

## Problem
Section 16 promises tenant alert rules. `alertRuleSchema` and `tenantSettings.alertRules` exist in
`packages/domain/src/config/tenant.ts`, but:

1. No GraphQL operation reads or sets them, and the webhook URL (a credential, stored only as
   `urlSecretRef`) has no way into the `SecretStore`.
2. The config compiler does not put them in the snapshot, and workers never read Aurora
   (REQ-ARC-006), so no runtime component can see them. `CompiledConfig` is frozen.
3. Nothing evaluates or delivers an alert.

## Proposed changes

### 1. Section 16: the tenant alert rules bullet is expanded
> Tenant alert rules: email or webhook (for example Slack) on chosen error codes, partners or overdue
> acknowledgements. A rule matches an artifact that enters `error` with one of its error codes, or
> whose partner is one of its partners, or whose `ackState` becomes `overdue`; when a rule names
> several conditions, all of them must hold. Each rule notifies at most once per 15 minutes; the
> notification names the rule, the first matching artifact (id, error code, partner, time), and links to
> the console's Errors view filtered for the rule. It never contains payload content. A failed delivery
> is logged and counted and never delays processing or indexing. Webhooks follow REQ-SEC-012.

### 2. `apps/api/schema.graphql`
```graphql
enum AlertNotifyKind { EMAIL WEBHOOK }

type AlertRule {
  name: String!
  errorCodes: [String!]
  partnerIds: [ID!]
  ackOverdue: Boolean!
  notifyKind: AlertNotifyKind!
  "Email recipients; empty for webhooks."
  emailTo: [String!]!
  "True when a webhook URL is stored. The URL is never returned (REQ-CH-004, REQ-SEC-003)."
  webhookSet: Boolean!
}

input AlertRuleInput {
  name: String!
  errorCodes: [String!]
  partnerIds: [ID!]
  ackOverdue: Boolean
  notifyKind: AlertNotifyKind!
  emailTo: [String!]
}

type AlertRulesPayload {
  rules: [AlertRule!]
  errors: [UserError!]!
}

extend type Query {
  alertRules: [AlertRule!]!
}

extend type Mutation {
  "Admin only. Replaces the tenant's alert rules; a webhook rule keeps its stored URL by name."
  setAlertRules(rules: [AlertRuleInput!]!): AlertRulesPayload!
  "Admin only. Stores the webhook URL of the named rule in the SecretStore."
  setAlertRuleWebhook(name: String!, url: String!): AlertRulesPayload!
}
```

### 3. `packages/ports/src/config.ts`
```ts
export interface CompiledConfig {
  // ...existing fields
  /** Tenant alert rules (section 16); webhook rules carry `urlSecretRef`, never a URL. */
  alertRules: CompiledAlertRule[];
}
export type CompiledAlertRule = AlertRule; // from @spur/domain
```

### 4. Not frozen
- The config compiler copies `tenant.settings.alertRules` into the snapshot; a change to the rules
  publishes a new snapshot like any configuration change.
- **Evaluation in the indexer.** The indexer already receives every tracking change, locally in process
  and in AWS from DynamoDB Streams, and both call the same function (section 4). For each change that
  moves an artifact to `error`, or its `ackState` to `overdue`, it reads the tenant's snapshot (cached by
  version) and matches the rules.
- **Throttle.** Before sending, a conditional `putState` on namespace `sys.alerts`, key `<rule name>`,
  with the 15-minute window start as its value, wins the right to notify for that window; a second
  indexer that loses the condition sends nothing. The `sys.` namespace follows the schedule sync's
  `sys.schedules` (`packages/engine/src/runs/schedules.ts`); open point 7 asks whether script state
  must be kept out of it.
- **Delivery.** Email through the `Mailer` port (SES in AWS, Mailpit locally). Webhooks are a JSON POST
  with the fields above, sent with the destination policy of REQ-SEC-012 (the channel policy and allowed
  networks), `https` only under runtime `aws`, no redirects, a 5-second timeout and no retry beyond one.
- **Errors.** A failed delivery logs `alert.delivery_failed` with the rule name and error code only
  and emits `AlertDeliveryFailures`; the indexer batch still succeeds.

## Options
- **A. Evaluate in the indexer, throttle per rule (recommended).** As above. Uses the change feed that
  exists; one extra state write per notification, not per document.
- **B. A digest in the 15-minute housekeeping pass.** Simpler throttling, but housekeeping works across
  tenants through GSIs and has no list of tenants or their snapshots, and `ArtifactFilter` filters by
  creation time, so an artifact created earlier that fails now would be missed. It needs further
  frozen changes (`ArtifactFilter` by update time and error code).
- **C. Evaluate in the workers where the error is raised.** Spreads alerting over every stage, misses
  errors set by sweeps and operators, and adds latency to the hot path.

## Recommendation
Option A.

## Frozen contracts

| Contract | Change |
| --- | --- |
| `apps/api/schema.graphql` | `AlertNotifyKind`, `AlertRule`, `AlertRuleInput`, `AlertRulesPayload`, `alertRules`, `setAlertRules`, `setAlertRuleWebhook` |
| `packages/ports/src/config.ts` | `CompiledConfig.alertRules`, `CompiledAlertRule` |
| `packages/db/schema`, `packages/tracking/src/keys.ts` | None |

## Compatibility
- Additive. A snapshot compiled before the change has no `alertRules`; the loader treats it as empty.
- The `indexer` function gains `secretsmanager:GetSecretValue` on the alert webhook secret prefix and
  `ses:SendEmail`; WP-602's indexer role changes accordingly.
- Emitted SDL, API report and the persisted-documents manifest change.

## Open points for the spec owner
1. **Option A, B or C.** Suggested: A.
2. **Conditions combine with AND.** Suggested: yes, as the expanded bullet says; a rule with only
   `ackOverdue` matches every overdue acknowledgement.
3. **Throttle window.** Suggested: 15 minutes per rule, the housekeeping cadence; not configurable in P7.
4. **Who edits.** Suggested: admins set rules and webhooks (like channel secrets and users); every role
   can read `alertRules`.
5. **Limits.** Suggested: at most 50 rules per tenant and 20 email recipients per rule.
6. **Webhook body.** Suggested: a plain JSON object (`rule`, `tenant`, `artifactId`, `errorCode`,
   `partnerId`, `at`, `consoleUrl`) that Slack incoming webhooks accept when wrapped as `{ "text": ... }`;
   the work package sends `{ "text": <one line>, "spur": <object> }`.
7. **`sys.` state namespaces.** `ctx.state` takes any namespace, and the planner found no check that keeps a script out of
   `sys.alerts` or `sys.schedules`. Suggested: the work package makes the translate stage refuse script
   state writes to namespaces starting with `sys.` with a `MAPPING_ERROR` that names the
   namespace.

## Decision
Approved by the spec owner (Clancy) on 2026-12-26.
