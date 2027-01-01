# WP-852: Aurora scale to zero in test: no reader, no RDS Proxy, one NAT gateway
Phase: P8 · Packages: infra/cdk (config schema, test.ts, data, network, API and migrate stacks, tests), packages/db (client pool options, resume-tolerant connect), apps/api (Lambda database wiring), apps/worker (migrate function), docs/runbooks · Depends on: none
Requirements: REQ-ARC-006, REQ-DB-001, REQ-SEC-001, REQ-SEC-011, REQ-ARC-004, NFR-07, NFR-11, NFR-12; section 4 (AWS topology); section 16 (alarms, runbooks); ADR-003, ADR-008; Q-692; spec owner decisions of 2027-01-01 (scale to zero in test; keep the pg driver; one NAT gateway in test); Q-1244, Q-1245 (open, provisional)

## Goal
The test environment's Aurora cluster can scale to 0 ACUs and pause when idle, to cut its idle
cost.
- In test, the cluster has a writer only, no reader and no RDS Proxy.
- The API and migrate keep the existing `pg` driver inside the VPC and connect directly to the
  writer. They close idle connections so the cluster can pause, and they tolerate the 15 to 30
  second resume, with a clear `SpurError` past the limit.
- Test also runs one NAT gateway instead of two. The API still needs NAT to reach SQS, Secrets
  Manager and Cognito.
- Staging and prod are unchanged: min ACU above 0, a reader, RDS Proxy, one NAT gateway per AZ.

**Test will differ from staging and prod in connection behaviour.** In test:
- the first request after an idle period waits for a resume;
- connections go straight to the writer, with no proxy multiplexing;
- the pool closes idle connections where RDS Proxy would keep them;
- the single NAT gateway is a single-AZ dependency.

So test can show resume delays that staging and prod never show, and can hide proxy-specific
behaviour, such as pinning or the proxy's own connection limits, that staging and prod have.
Q-1244 asks the spec owner whether that is acceptable.

## Facts this design rests on (AWS docs, read 2027-01-01)
From *Scaling to Zero ACUs with automatic pause and resume for Aurora serverless*,
`AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html`:
- Min capacity 0 ACUs needs Aurora PostgreSQL 16.3, 15.7, 14.12, 13.15 or later. Spur runs 17.x
  (`config.database.engineVersion`).
- The idle interval (`SecondsUntilAutoPause`) is 300 to 86,400 seconds, default 300.
- "If any user-initiated connections are open to an Aurora serverless instance, the instance
  won't pause."
- "If your Aurora cluster has an associated RDS Proxy, the proxy maintains an open connection to
  each DB instance in the cluster", so the cluster never pauses.
- The writer and readers in failover tiers 0 and 1 pause and resume together. Test has no reader.
- Resume is typically about 15 seconds, and "30 seconds or longer" after more than 24 hours
  paused. AWS recommends client connect timeouts longer than 15 s (30 s for long idle periods),
  and retrying failed connections about three times.
- A connection attempt, even with bad credentials, resumes the instance. Changing parameter
  groups, scaling range or engine version also resumes it. After an administrative wake-up,
  Aurora waits at least 20 minutes before pausing again.
- While paused, CloudWatch gets 0 for `ServerlessDatabaseCapacity` and `ACUUtilization`. Events
  `RDS-EVENT-0370` to `RDS-EVENT-0374` record pause and resume.

## Inputs
- `infra/cdk/src/config/schema.ts`: `acu` (min 0.5), `database` block, `natGateways` rule
  (must equal the AZ count, around line 744).
- `test.ts`: `natGateways: 2`, `minCapacity: 0.5`. `staging.ts` and `prod.ts` stay as they are.
- `infra/cdk/src/stacks/data-stack.ts`:
  - the writer plus a reader with `scaleWithWriter: true`;
  - `DatabaseProxy` with the application secret;
  - the cluster security group, which admits "RDS Proxy and migrate only".
- `network-stack.ts`: the `rdsProxy` security group, and the API and migrate egress to it.
- `api-stack.ts`: `SPUR_DATABASE_HOST: data.proxy.endpoint` and the CA bundle for the proxy.
  Also `migrate-stack.ts`.
- `packages/db/src/client.ts` (pool options) and `migrate.ts` (session advisory lock on one
  client).
- `apps/api/src/lambda.ts`: opens the pool from the secret on first request, with `select 1`,
  refused-login handling and readiness.
- `apps/api/src/wiring.ts` lines 198 and 430, `import-lambda.ts`, `provider-reconcile-lambda.ts`.
- `apps/worker/src/lambda/migrate.ts`.
- `docs/runbooks/aurora-capacity-max.md`, `deploy.md`.

## Design
1. **Config** (`database` block):
   - `minCapacity` may be 0 (new `acuOrZero`). When it is 0, `secondsUntilAutoPause` (300 to
     86,400, default 300) is allowed and required, and the engine version must support 0
     (17.x does).
   - `reader: boolean` (default true).
   - `proxy: boolean` (default true).
   - `minCapacity: 0` with `proxy: true` is refused with "RDS Proxy keeps the cluster awake; set
     proxy: false to allow auto-pause".
   - `idleSessionTimeoutSeconds` (optional, 30 to 3,600) applies only when `proxy` is false. See
     item 4.
   - Staging and prod must keep `reader: true`, `proxy: true` and `minCapacity >= 0.5`. The
     schema refuses anything else for `envName` staging or prod, so the option is test-only.
2. **NAT**: the `natGateways` rule becomes "equal to the AZ count, except in test, where 1 to the
   AZ count is allowed". `test.ts` sets 1. Staging and prod keep one per AZ.
   - In test, the `egressAddresses` query then returns one address (REQ-ARC-004), which is
     correct for test.
   - The channel subnets in the second AZ route through the one NAT gateway.
3. **Data stack**: build the reader only when `reader` is true, and `DatabaseProxy` only when
   `proxy` is true.
   - With no proxy, the cluster security group admits the API and migrate groups directly on
     the database port.
   - No `rdsProxy` group rules are created.
   - `SPUR_DATABASE_HOST` is the writer endpoint.
   - The cluster's `serverlessV2MinCapacity` is 0 with the auto-pause interval. If the pinned
     `aws-cdk-lib` has no typed property for the interval, use the L1 override
     `ServerlessV2ScalingConfiguration.SecondsUntilAutoPause` and test it.
   - Output `DbEndpoint`, with the proxy endpoint or the writer endpoint, under the existing
     export name, so dependents do not change.
4. **Connections that let the cluster pause**. A Lambda container is frozen between invocations,
   and a frozen container's pool timers do not run. So a client-side idle timeout alone leaves
   sockets open, and keeps the cluster awake, for as long as warm containers live. Two measures
   apply together, both only when `proxy` is false:
   - **Server side**: migrate sets the application role's `idle_session_timeout` to
     `idleSessionTimeoutSeconds` (test: 60 s). It uses
     `ALTER ROLE spur_app SET idle_session_timeout = ...` in the same step that sets its password
     today. It is configuration, not a schema migration, so `packages/db/schema` does not change.
     With a proxy, migrate resets it (`ALTER ROLE ... RESET idle_session_timeout`). Aurora then
     closes idle sessions, frozen or not.
   - **Client side**: the pool takes `idleTimeoutMillis` (default 10 s when no proxy) and
     `allowExitOnIdle`.
     - On every checkout, a client the server has closed is discarded: SQLSTATE `57P05`
       "terminating connection due to idle-session timeout", or `ECONNRESET`. The query is
       retried once on a fresh connection, but only when the statement had not started (checkout
       or connect failure, not mid-transaction). It is never retried after a write was sent.
5. **Resume tolerance**:
   - Use `connectionTimeoutMillis` 35 s for new connections when no proxy. Keep today's value
     with a proxy.
   - Retry connect failures that resume can cause with backoff (1 s, 2 s, 4 s, 8 s, then 8 s),
     inside a total budget of `resumeBudgetMs`. The failures are timeouts, `ECONNREFUSED`,
     `57P03` "the database system is starting up", and too many connections (`53300`).
   - The budget defaults to 25 s for the API, which must answer inside API Gateway's 29 s and
     the function's 29 s timeout, and 120 s for migrate.
   - Past the budget, throw `SpurError('DATABASE_RESUMING', ...)`. This is a new catalogue code in
     `packages/domain/errors.ts` (not frozen): retryable true, severity warning, help "The
     configuration database was paused and is resuming; try again in a few seconds".
   - The API maps it to a GraphQL error with `extensions.code: 'INTERNAL'` and
     `extensions.retryAfterSeconds: 15` (SPEC-Q-1245). `/readyz` answers 503 with `Retry-After`.
   - Authentication failures (`28P01`, `28000`) are never retried as resume, and keep today's
     refused-login path (Q-692).
   - Only connects are retried. A statement that was sent is never retried.
6. **Migrate** uses the same connect path with the 120 s budget. It still connects to the writer
   (no proxy in any environment, because its advisory lock needs one session). It already runs
   inside the VPC.
7. **Alarms and runbooks**:
   - Add `docs/runbooks/aurora-auto-pause.md`, linked from `aurora-capacity-max.md`. It covers
     how to tell paused from down (`ServerlessDatabaseCapacity` 0, events 0370 to 0374), why the
     cluster may not pause (open connections, a proxy, a reader in tier 0 or 1, maintenance
     wake-ups), the expected first-request delay, and how to turn auto-pause off (min 0.5).
   - "Aurora capacity at maximum" is unchanged. No alarm may treat 0 capacity as a failure in
     test.

## Deliverables
- Config schema, `test.ts` changes and config tests.
- Data, network, API and migrate stack changes and assertion tests.
- `packages/db`: pool options, `openResilientPool` (connect retry with budget), the idle-client
  discard, the `DATABASE_RESUMING` code, and unit tests.
- `apps/api` and `apps/worker` wiring for the options: env `SPUR_DATABASE_IDLE_TIMEOUT_MS`,
  `SPUR_DATABASE_RESUME_BUDGET_MS`, `SPUR_DATABASE_CONNECT_TIMEOUT_MS`, set by CDK from config.
- The migrate step that sets or resets `idle_session_timeout`.
- Runbook notes.

## Acceptance criteria
- [ ] AC1 The test template has these properties, checked by CDK assertion tests:
  - `ServerlessV2ScalingConfiguration.MinCapacity` is 0 and `SecondsUntilAutoPause` is 300;
  - one DB instance (the writer) and no reader;
  - no `AWS::RDS::DBProxy` and no proxy target group;
  - exactly one `AWS::EC2::NatGateway` and one NAT EIP;
  - the API and migrate functions' `SPUR_DATABASE_HOST` resolves to the cluster writer endpoint;
  - the cluster security group admits the API and migrate groups on the database port.
- [ ] AC2 The staging and prod templates are unchanged by this package: min capacity, reader,
  proxy, NAT count, env and security group rules. This is checked by snapshot-comparing their
  synthesized database, network, API and migrate resources before and after (NFR-07).
- [ ] AC3 The config schema refuses each of these with a message naming the path:
  - `minCapacity: 0` with `proxy: true`;
  - `minCapacity: 0` without `secondsUntilAutoPause`;
  - `secondsUntilAutoPause` outside 300 to 86,400;
  - `reader: false`, `proxy: false`, `minCapacity < 0.5` or `natGateways` below the AZ count for
    staging or prod.
- [ ] AC4 Against the local Postgres 17 container, with `idle_session_timeout` set for the app
  role, a pool left idle past the timeout serves the next query. It discards the closed client
  (`57P05`) and the query succeeds, with no error surfaced. Afterwards `pg_stat_activity` shows no
  idle `spur_app` session older than the timeout plus 5 s.
- [ ] AC5 Resume simulation, with a TCP proxy in the test that refuses or stalls connections:
  - a stall of 20 s makes the first API query succeed after about 20 s;
  - a stall past the 25 s budget makes it fail with `SpurError` `DATABASE_RESUMING`;
  - GraphQL answers `extensions.code: 'INTERNAL'` with `retryAfterSeconds`;
  - `/readyz` answers 503 with `Retry-After`;
  - a refused login (`28P01`) is not retried and follows the Q-692 path.
- [ ] AC6 No statement is retried after it was sent. A test kills the connection mid-query and
  mid-transaction, asserts one attempt, and asserts the error is surfaced.
- [ ] AC7 Migrate tolerates a 60 s stall within its 120 s budget. It still takes the advisory
  lock on one session and applies migrations. It sets `idle_session_timeout` for the app role
  when `proxy` is false, and resets it when true (integration test on the local container).
- [ ] AC8 RLS is unchanged: the existing cross-tenant repository tests pass with the new pool
  options (REQ-DB-001, REQ-SEC-001).
- [ ] AC9 The runbook exists and is linked. `runbooks.test.ts` passes. The WP's "test differs
  from staging and prod" paragraph is copied into `docs/runbooks/aurora-auto-pause.md`.

## Test plan
- CDK assertion and config tests.
- `packages/db` unit tests for retry classification and budget, with fake timers.
- Integration tests against the local Postgres container for the idle timeout, the stall proxy
  and migrate.
- No AWS run is required (CR-131). The runbook gives the manual check for the first test deploy:
  wait 6 minutes idle, see `ServerlessDatabaseCapacity` at 0, load the console, see about 15 s on
  the first request.

## Out of scope
- The RDS Data API. The spec owner decided on 2027-01-01 not to use it: stages share one access
  path.
- Moving any function out of the VPC.
- Changing staging or prod.
- Any change to `packages/db/schema` or other frozen contracts. If one turns out to be needed,
  write a CR and stop.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
