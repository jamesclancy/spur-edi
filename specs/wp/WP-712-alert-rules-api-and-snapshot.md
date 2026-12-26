# WP-712: Tenant alert rules: API, webhook secret and snapshot (CR-042)
Phase: P7 · Packages: apps/api (`schema.graphql`, resolvers), packages/graphql (schema, resolvers, emitted SDL, mock), packages/ports (`config.ts` `CompiledConfig.alertRules`), packages/config-compiler (copy rules into the snapshot), packages/domain (limits on `alertRuleSchema`), apps/web (alert rules screen under admin) · Depends on: WP-012, WP-505, WP-512, WP-502
Requirements: section 16 "Observability" (tenant alert rules); REQ-ARC-006, REQ-CH-004, REQ-SEC-003, REQ-SEC-008; section 15 role matrix; CR-042; Q-700; P7 backlog entry of 2026-12-25 (Q-700, P6 plan #325)
Start condition: CR-042 has `Status: approved`. A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
Admins can read and set their tenant's alert rules and store a webhook URL per rule through the API, as
CR-042 is approved: `alertRules`, `setAlertRules` and `setAlertRuleWebhook`, with the URL kept only in
the `SecretStore` and never returned. Every change is audited without the URL and publishes a new
config snapshot whose `alertRules` the runtime reads (REQ-ARC-006). The console has an alert rules
screen. Delivery is WP-713.

## Inputs
- CR-042 as approved; `packages/domain/src/config/tenant.ts`; the channel secret flow (`setChannelSecret`) as the pattern for the webhook URL; the config compiler and snapshot publish path.

## Deliverables
1. CR-042 SDL and `CompiledConfig` changes; emitted SDL; mock resolvers.
2. Resolvers with validation through `alertRuleSchema` and the limits of CR-042 open point 5; `setAlertRules` keeps stored webhook refs by rule name and drops the secrets of removed rules.
3. Snapshot compile of `alertRules`; the loader treats a snapshot without them as empty.
4. Console screen: list, edit, webhook set or replace (write-only field), schema-driven validation messages.

## Acceptance criteria
- [ ] AC1 `setAlertRules` with a valid list replaces the rules, publishes a snapshot whose `alertRules` equal them, and writes an audit event (REQ-ARC-006, REQ-SEC-008).
- [ ] AC2 An invalid rule (no condition, unknown error code, more than 50 rules, more than 20 recipients) answers `UserError`s with paths and changes nothing (REQ-CON-003).
- [ ] AC3 `setAlertRuleWebhook` stores the URL in the `SecretStore`; `alertRules` then shows `webhookSet: true` and no query, audit entry, log or bundle contains the URL (REQ-CH-004, REQ-SEC-003).
- [ ] AC4 Under runtime `aws` a webhook URL that is not `https` is refused with a `UserError` (CR-042).
- [ ] AC5 Only admins may call the two mutations; every role can read `alertRules` (CR-042 open point 4).
- [ ] AC6 A snapshot published before this package loads with empty `alertRules`.
- [ ] AC7 Console unit test: the webhook field is write-only and the screen shows `webhookSet`.

## Test plan
Resolver tests through the API harness; config-compiler tests; console unit tests.

## Out of scope
Evaluating and delivering alerts (WP-713). Alert rules in config bundles (a follow-up once bundles are revisited).

## Size
About 900 to 1,200 changed lines, not counting the emitted SDL and API report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
