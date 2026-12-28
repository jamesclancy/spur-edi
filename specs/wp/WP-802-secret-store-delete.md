# WP-802: `SecretStore.delete` and secret clean-up (CR-088)
Phase: P8 · Packages: packages/ports (`secrets.ts`, contract suite), packages/adapters-local, packages/adapters-aws (Secrets Manager adapter), packages/graphql (`setAlertRules` clean-up) · Depends on: WP-003, WP-604, WP-712
Requirements: REQ-SEC-003, REQ-CH-004; CR-088; CR-042 ("drops the secrets of removed rules"); P7 backlog entry of 2026-12-26 ("a CR for `SecretStore.delete` (Q-805)"); P8 backlog entries 3 and 6

## Goal
`SecretStore` can delete a secret, every adapter implements it and passes the contract suite, and
`setAlertRules` deletes the webhook URL secrets of rules it removes. Webhook subscriptions (WP-811)
use the same method for deletion and rotation.

## Inputs
CR-088 as approved; the SecretStore contract suite in `packages/ports/contract`; the memory, env and
Secrets Manager adapters; `packages/graphql/src/alert-rules.ts`.

## Deliverables
1. `delete(ref)` on the port, as CR-088 words it.
2. Memory and env adapters; the Secrets Manager adapter schedules deletion with the shortest recovery
   window (CR-088 open point 1).
3. Contract suite cases from CR-088.
4. `setAlertRules` deletes secrets of removed webhook rules after the transaction commits; a failed
   delete is logged and counted, never fails the mutation.

## Acceptance criteria
- [ ] AC1 Every adapter passes the new contract cases: delete then get is NOT_FOUND; deleting twice
  and deleting an unknown ref succeed (CR-088).
- [ ] AC2 The Secrets Manager adapter calls delete with the 7-day recovery window and never with force
  delete (test with the mocked client, as the existing adapter tests do).
- [ ] AC3 After `setAlertRules` removes a webhook rule, its secret ref answers NOT_FOUND; the audit
  entry contains no URL (REQ-SEC-003).
- [ ] AC4 A failing delete leaves the rules saved and writes one structured log line with the ref's
  rule name, never the URL.

## Test plan
Contract suite against memory and env adapters; mocked-client unit test for Secrets Manager; one test
against the real test account where WP-604's suite already runs; resolver test for alert rules.

## Out of scope
Channel secret deletion (CR-088 open point 2); webhook secrets (WP-811).

## Frozen contracts
`packages/ports/src/secrets.ts` through CR-088.

## Size
About 400 to 600 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
