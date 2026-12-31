# WP-810b: Auth-stack deploys keep tenant providers on the console client
Phase: P8 · Packages: packages/db (a function-only migration, `src/repositories/identity-providers.ts`; not `schema/`), apps/api (`src/sources/identity-providers.ts` lock export, a new `src/provider-reconcile.ts`, a new `src/provider-reconcile-lambda.ts`, `src/wiring.ts`), packages/adapters-local (`src/identity-memory.ts` test helper only), infra/cdk (`src/stacks/api-stack.ts`, `src/stacks/entries.ts`, `src/stacks/observability-stack.ts`, tests), docs/runbooks (new alarm runbook, `deploy.md`, `eventbridge-delivery-failed.md`) · Depends on: WP-810
Requirements: REQ-SEC-016, REQ-SEC-011, REQ-SEC-003, REQ-CON-008; section 16 (alarms, a runbook for every alarm); CR-091; Q-1067 (decision 3, "blocking before go-live"); WP-810 section "Blocking before go-live (Q-1067c)"; Q-1083 to Q-1085

## Goal
A deploy of the auth stack no longer leaves tenant single sign-on broken. CloudFormation owns the
console app client and writes the template's `SupportedIdentityProviders` back on every update of the
client, which drops each tenant provider WP-809 added through `UpdateUserPoolClient`. When this is
done, a reconcile function re-applies every tenant provider from the database right after each
auth-stack deploy (an EventBridge rule on the stack's status change) and on a schedule as a backstop.
It goes through the frozen `IdentityProviderAdmin.setEnabled` port only, under the same
deployment-wide advisory lock WP-810 put on `set`, `setEnabled` and `remove`, so it never races an
admin's toggle. A reconcile that fails raises an alarm. This closes the last of the three Q-1067c
problems; after it merges, the go-live block on tenant SSO can be lifted by the spec owner.

## Inputs
- Q-1067 decision 3 and WP-810's "Blocking before go-live (Q-1067c)" section; the WP-810 PR (#457)
  follow-up that proposes this package.
- `apps/api/src/sources/identity-providers.ts` after WP-810: `PROVIDER_LIST_LOCK`
  (`spur:identity-provider-list`) and the `pg_advisory_xact_lock(hashtextextended(...))` helper.
- `packages/adapters-aws/src/cognito-identity-providers.ts`: `setEnabled` describes the provider,
  describes the client, and calls `UpdateUserPoolClient` (with every client field copied) only when
  the list must change, so it is already idempotent.
- `packages/adapters-local/src/identity-memory.ts` (memory adapter) and the port contract suite.
- `packages/db/migrations/0009_tenant_identity_providers.sql` (RLS on `tenant_identity_provider`,
  the definer-function pattern of `tenant_identity_provider_for_domain`) and migrations 0003 and 0005
  as precedents for a function-only migration.
- `infra/cdk/src/stacks/auth-stack.ts` (the console client and its template provider list),
  `api-stack.ts` (`IDENTITY_PROVIDER_ACTIONS`, the `import` function as the pattern for a second API
  entry with database access), `workers-stack.ts` (housekeeping's schedule and scheduler role),
  `inbound-stack.ts` (EventBridge rules), `observability-stack.ts` (`ALARM_IDS`, `alarm()`).

## Deliverables
1. **Listing function (migration).** A new migration (the next free number) adds
   `tenant_identity_providers_for_reconcile()`, `SECURITY DEFINER`, `STABLE`,
   `SET search_path = pg_catalog, public`, returning `TABLE(name text, enabled boolean)` for every
   row of `tenant_identity_provider`: names and flags only, no tenant id, type, domain or timestamp.
   `EXECUTE` is revoked from `PUBLIC` and granted to `spur_app` only. Forward-only, expand-only. The
   repository gains `providersForReconcile(db)` that calls it. `packages/db/schema/index.ts` does not
   change.
2. **Shared lock.** `apps/api/src/sources/identity-providers.ts` exports the lock helper it already
   uses (today a module-private `lockProviderList`), so the reconcile takes the identical lock; no
   second lock name or key exists.
3. **Reconcile (`apps/api/src/provider-reconcile.ts`).** `reconcileTenantProviders(deps)` with
   `{ db, admin: IdentityProviderAdmin, logger, clock }`:
   - one transaction (not tenant-bound): take the provider-list lock, read the rows through the
     listing function, then for each row call `admin.setEnabled(name, row.enabled)`, in name order;
   - enabled rows are put back on the client; disabled rows are taken off if a failed transaction
     or a manual change left them on (SPEC-Q-1084);
   - one row's failure does not stop the others; the function returns
     `{ checked, failed }` counts and throws `SpurError('INTERNAL', ...)` after the loop when
     `failed > 0`, so the Lambda reports an error;
   - it never calls `upsert` or `remove`, and never reads or receives a client secret.
   - Log lines (REQ-CON-008): one summary line with the counts and duration; one line per failure
     with the provider name, the operation and the AWS error name only.
4. **Lambda entry (`apps/api/src/provider-reconcile-lambda.ts`).** Built like `import-lambda.ts`:
   database through the RDS Proxy with the CA bundle, the Cognito adapter from
   `SPUR_COGNITO_USER_POOL_ID` and `SPUR_COGNITO_CONSOLE_CLIENT_ID`. It accepts the EventBridge event
   or the scheduled event, checks the envelope with Zod (source, detail type, and for the stack event
   the status of SPEC-Q-1085), ignores anything else with a log line, and ignores the event body
   otherwise (the reconcile is the same whatever woke it). `wiring.ts` exposes the pieces it needs;
   no reconcile runs under `local` or `memory` except in tests.
5. **CDK (`infra/cdk/src/stacks/api-stack.ts`, `entries.ts`).**
   - A `provider-reconcile` entry in `API_FUNCTION_ENTRIES` and `BUNDLED_ENTRIES`, and a
     `SpurFunction` `ProviderReconcile` in the API's VPC with its own role and a timeout of
     5 minutes; the advisory lock, not reserved concurrency, keeps runs one at a time.
   - Role (REQ-SEC-011): `cognito-idp:DescribeIdentityProvider`, `cognito-idp:DescribeUserPoolClient`
     and `cognito-idp:UpdateUserPoolClient` on the pool's ARN only; the application database secret
     only, as the API reads it; nothing else (no Create/Update/Delete identity provider, no user,
     group or pool action, no queue, table or bucket grant).
   - An EventBridge rule `spur-<env>-auth-stack-updated`: source `aws.cloudformation`, detail type
     `CloudFormation Stack Status Change`, the auth stack only (matched by the stack's ARN or name,
     never every stack in the account), statuses per SPEC-Q-1085; target the function with retries.
   - A backstop schedule every 15 minutes (SPEC-Q-1083), following housekeeping's pattern (EventBridge
     Scheduler with a scheduler role allowed to invoke this function only), or a scheduled rule if
     the builder shows it is simpler with the same guarantees.
   - The rule lives in the API stack, which already depends on the auth stack; the auth stack does
     not change.
6. **Alarm (`observability-stack.ts`).** A new alarm id `identity-provider-reconcile`: the function's
   `Errors` above 0 in 15 minutes, to the alarm topic, missing data not breaching. The rule's
   `FailedInvocations` and the schedule's dropped invocations join `eventbridge-delivery-failed`.
7. **Runbooks.** `docs/runbooks/identity-provider-reconcile.md` (what it means: tenant SSO may be
   off for some tenants; first checks; how to run the function by hand; when to escalate), a line in
   `deploy.md` (after an auth-stack deploy, the reconcile runs on its own; how to confirm it did), and
   the new rule and schedule named in `eventbridge-delivery-failed.md`.

## Acceptance criteria
- [ ] AC1 After a simulated auth-stack deploy that resets the console client's list to the template's
  (`COGNITO` plus platform providers), one reconcile puts back every enabled tenant provider, keeps the
  platform providers, and does not add any disabled one (REQ-SEC-016). Proved twice: Postgres int test
  with the memory adapter, and the Cognito adapter with a mocked client whose
  `SupportedIdentityProviders` was reset; the second also shows the other client fields are sent
  unchanged.
- [ ] AC2 Idempotent: a second reconcile with nothing changed makes no `UpdateUserPoolClient` call
  (mocked client) and leaves the list identical; reconciling twice in a row equals reconciling once.
- [ ] AC3 Same lock as `setEnabled`: the reconcile takes `PROVIDER_LIST_LOCK` through the exported
  helper before it reads the rows. An int test with a slow service runs a reconcile and a tenant's
  `setTenantIdentityProviderEnabled(false)` at the same time, and the final client list matches the
  rows (the provider is off); the test fails if the reconcile skips the lock.
- [ ] AC4 A disabled row whose provider is still on the client is taken off (SPEC-Q-1084).
- [ ] AC5 Failure: when `setEnabled` fails for one provider (a throttle or `NOT_FOUND`), the others are
  still reconciled, the run throws, the handler reports an error, and the CDK test shows the
  `identity-provider-reconcile` alarm on the function's `Errors` with the `spur:alarm-id` tag and its
  runbook file present (runbooks test).
- [ ] AC6 No secrets or payload in logs (REQ-SEC-003, REQ-CON-008): the test captures every log line of
  a run with a failing provider and finds no client secret, provider details, email, domain or AWS
  request body; failure lines carry only the provider name, operation and error name.
- [ ] AC7 Least privilege (REQ-SEC-011): the CDK test shows the reconcile role can call exactly the
  three Cognito actions above on the pool's ARN and read only the application database secret; the
  scheduler role can invoke only this function; the IAM audit test has no wildcard resource for them.
- [ ] AC8 The listing function returns only names and flags, is executable by `spur_app` and not by
  `PUBLIC`, and returns every tenant's rows despite RLS (db int test).
- [ ] AC9 CDK test of the triggers: the rule's event pattern has source `aws.cloudformation`, the
  stack status change detail type, the auth stack only and the statuses of SPEC-Q-1085, and targets the
  function; the schedule runs every 15 minutes and targets the function; the function is in
  `BUNDLED_ENTRIES` (esbuild guard).
- [ ] AC10 The handler ignores an event of another source or stack, or another status, with no port
  call (unit test).
- [ ] AC11 Go-live check, manual (WP-810 review, PR #457): browsers may apply the CSP `form-action`
  rule to the whole redirect chain after the sign-in form posts, from Cognito on to a tenant's
  external identity provider. The `/sign-in` page allows only `'self'` and the Cognito issuer origin,
  and the local mock provider cannot show whether a browser blocks the next hop. Before tenant SSO is
  turned on in a real environment, sign in through `/sign-in` with a real external provider (OIDC
  and SAML) in current Chrome, Firefox and Safari, and record the result in the go-live notes. If a
  browser blocks it, raise a question before go-live.

## Test plan
- `packages/db/test`: listing function int test (AC8).
- `apps/api/test/provider-reconcile.test.ts`: unit tests with a fake port and captured logs (AC2, AC4,
  AC5, AC6, AC10); `apps/api/test/identity-providers.int.test.ts`: reset-and-restore and the
  concurrent toggle under the lock (AC1, AC3).
- `packages/adapters-aws/test/cognito-identity-providers.test.ts`: reconcile through the real adapter
  over a mocked client reset to the template list (AC1, AC2). If a helper to clear the memory
  adapter's client list helps the int test, add it in `identity-memory.ts` as test-only.
- `infra/cdk/test/api.test.ts`, `observability.test.ts`, `runbooks.test.ts`, `iam-audit.test.ts`,
  `bundle.test.ts` (AC5, AC7, AC9).

## Out of scope
- Making CloudFormation stop managing the client's provider list (a custom resource, or moving the
  client out of the auth stack). The window between a deploy and the reconcile is accepted per
  SPEC-Q-1083.
- `spur-` providers on the client that have no row at all: the frozen port cannot list the client's
  providers; a port change would need a CR (follow-up, see SPEC-Q-1084).
- A console client replaced by CloudFormation (a new client id); that breaks more than SSO and is a
  deploy review matter.
- Tenant providers on the MCP app client (WP-809 follow-up); provider URL normalisation and the
  `verifyDomain` re-claim window (WP-809 review notes 3 and 5).
- Lifting the go-live block on tenant SSO: the spec owner does that after merge, recorded in WP-810's
  section and the G7 runbook (WP-838).

## Frozen contracts
None. The port is used as frozen (`setEnabled` only). The new database function lives in a migration;
`packages/db/schema/index.ts` (the frozen Drizzle schema) does not change, as with the definer
functions of migrations 0003 (WP-505) and 0005 (WP-532). No GraphQL change. No CR is needed.

## Size
About 400 to 600 changed lines: migration and repository ~50, reconcile and handler ~150, CDK ~120,
runbooks ~60, tests ~220.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
