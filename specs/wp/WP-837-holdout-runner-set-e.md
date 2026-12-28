# WP-837: Holdout runner support for set E: webhooks and synchronous calls (CR-093)
Phase: P8 · Packages: tools/holdout-runner (manifest schema, `sync` step, webhook subscriptions and expectations), tools/partner-simulator (webhook receiver endpoint), specs/holdout-format.md (CR-093 text) · Depends on: WP-813, WP-821, WP-314f, WP-314i, WP-314m
Requirements: section 17 holdout sets and Gate G7; REQ-API-015, REQ-API-016, REQ-SEC-017; CR-093 (approved 2026-12-28, include MCP)

## Goal
The holdout runner can run set E manifests: it creates webhook subscriptions for a scenario, points them
at a partner-simulator receiver that records signed requests, checks `expect.webhooks` (signatures
verified), and runs `sync` steps against the synchronous endpoints, reporting by scenario and symptom
only. The `mcp` step of CR-093 is WP-837b.

## Inputs
CR-093 as approved; the format 2 manifest code (WP-314f), HTTP steps (WP-314i) and console journeys
(WP-314m); the HTTP twin capture (WP-408b); the signing rules of Q-962.

## Deliverables
1. CR-093 text applied to `specs/holdout-format.md`.
2. Manifest schema: set `E`, `webhooks`, `expect.webhooks`, `sync` step.
3. Partner-simulator webhook endpoint per scenario path; captured requests kept in memory for the run.
4. Signature verification with the secret from `rotateWebhookSecret`, held in memory only.
5. Report lines with no captured values or response content.

## Acceptance criteria
- [ ] AC1 A sample set E manifest written for the runner's own tests (not a holdout scenario) passes on the
  local stack: one inbound file produces `received`, `translated` and `sent` events matched by
  `expect.webhooks`.
- [ ] AC2 A request with a changed body fails the scenario with a symptom naming subscription and event
  type only.
- [ ] AC3 A `sync` step compares issues and outputs with the format 1 compare rules and reports status
  and codes only.
- [ ] AC4 Subscriptions are deleted at scenario end, also after a failure.
- [ ] AC5 Format 1 and existing format 2 manifests behave as before (existing runner tests unchanged).

## Test plan
Runner unit tests; one integration run of the sample manifest on the local stack.

## Out of scope
Writing set E scenarios (the holdout writer, outside the repository); the `mcp` step (WP-837b).

## Frozen contracts
None (`specs/holdout-format.md` through CR-093).

## Size
About 1,000 to 1,300 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
