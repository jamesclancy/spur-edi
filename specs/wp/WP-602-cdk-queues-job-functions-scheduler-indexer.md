# WP-602: CDK job queues, job functions, scheduler and indexer
Phase: P6 · Packages: infra/cdk, apps/worker (`src/lambda/` entry files only) · Depends on: WP-601, WP-601b, WP-604b, WP-301b, WP-309c, WP-311, WP-312
Requirements: REQ-ARC-002, REQ-ARC-004, REQ-ARC-005, REQ-ARC-006, REQ-SEC-011, REQ-SEC-012, REQ-SRCH-001, NFR-02, NFR-07, NFR-09; section 4 "AWS topology" (DLQs with `maxReceiveCount` 5, batch size 10 with partial batch responses, reserved concurrency on `job-deliver` and `poll-channel`; functions outside the VPC except the four named); section 8 "Run modes" (scheduled); section 16 "Operations" (housekeeping daily and every 15 minutes); CR-038; Q-289, Q-691, Q-701

## Goal
The workers stack synthesizes the engine's queues and the functions that consume them: four SQS
standard queues (`ingest`, `process`, `flush`, `deliver`), each with its own DLQ; `poll-channel` on the
`ingest` queue and `job-deliver` on the `deliver` queue in the channel subnets with reserved
concurrency; `job-process` and `job-flush` outside the VPC; the `housekeeping` function with its two
schedules; the `indexer` on the tracking table's stream; and the EventBridge Scheduler group and role
through which the `ScheduleStore` adapter (WP-604) sends poll ticks to the `ingest` queue. Every
function has its own least-privilege role and the `aws` adapter environment that WP-604b defines.
Proven by synth and assertion tests.

## Inputs
- WP-601 and WP-601b outputs: VPC, channel subnets and security groups, KMS key, payload bucket, tracking table and stream, OpenSearch domain, secrets prefix.
- WP-604b: `awsAdapterEnvSchema` (the environment variable names and meanings the `aws` adapter set reads) and the `aws` builds of the worker, housekeeping and indexer entries.
- Existing entries: `apps/worker/src/lambda/{ingest,process,flush,deliver,housekeeping}.ts` (`sqsHandler` returns partial batch failures; housekeeping takes `{ "kind": "every15m" }` or `{ "kind": "daily" }`), `apps/indexer/src/lambda.ts` (Streams with `ReportBatchItemFailures`).
- Q-691: `poll-channel` is the `ingest` queue consumer; `job-ingest` (pushed files) is WP-602c.
- Q-289: under `aws` the API calls `syncSchedules` after each publish; schedules target the `ingest` queue.

## Deliverables
1. **Queues**: `spur-<env>-<queue>` for the four queues, SSE with the environment key, each with a DLQ (`maxReceiveCount` 5, 14-day retention), visibility timeout at least six times the consuming function's timeout (from config).
2. **Function construct** `src/constructs/spur-function.ts`: Node.js 24 (`nodejs24.x`), arm64, ESM bundle built with esbuild from the entry file, memory and timeout from config, log retention from config, environment from `awsAdapterEnvSchema` (typed so a missing or misspelt variable is a compile error), its own role. Tests may use a prebuilt stub asset so synth stays fast; the real bundle is checked by one test.
3. **Functions**: `poll-channel` (entry `apps/worker/src/lambda/poll-channel.ts`, a re-export of the `ingest` handler per Q-691), `job-process`, `job-flush`, `job-deliver`, each with an SQS event source (batch size 10, `ReportBatchItemFailures`). `poll-channel` and `job-deliver` in the channel subnets with the channel security group and reserved concurrency from config; `job-process` and `job-flush` outside the VPC (section 4).
4. **Housekeeping**: function outside the VPC with two EventBridge Scheduler schedules (`rate(15 minutes)` sending `{ "kind": "every15m" }`, daily sending `{ "kind": "daily" }`), a role for the scheduler limited to invoking that function, and IAM for the GSI2, GSI3 and both GSI5 queries.
5. **Scheduler for polls**: a schedule group `spur-<env>-polls` and a scheduler execution role allowed only `sqs:SendMessage` on the `ingest` queue (and KMS for its key). The group name and role ARN go into the API's and housekeeping's environment as `awsAdapterEnvSchema` names them. The API function itself is WP-602b; this package exports what it needs.
6. **Indexer**: function outside the VPC on the table stream (starting position `TRIM_HORIZON`, batch size and window from config, `ReportBatchItemFailures`, bisect on error, a bounded retry count, on-failure destination an SQS DLQ), IAM `es:ESHttpPost`/`es:ESHttpPut`/`es:ESHttpGet` on the domain only.
7. **IAM**: per function, only the actions it uses on the specific table and its indexes, the bucket's `t/` objects, the queues it sends to, the channel secret prefix (functions that read channel secrets), the KMS key, and the domain. A shared test helper fails on any `Resource: "*"` unless the action is on an allow-list with a comment saying AWS requires it (REQ-SEC-011).
8. Outputs: queue URLs and ARNs, DLQ ARNs, function names (for WP-605 alarms).

## Acceptance criteria
- [ ] AC1 Four job queues exist, each encrypted with the environment key and with a DLQ at `maxReceiveCount` 5 (section 4).
- [ ] AC2 `poll-channel`, `job-process`, `job-flush` and `job-deliver` consume their queues with batch size 10 and `ReportBatchItemFailures` (section 4, NFR-09).
- [ ] AC3 `poll-channel` and `job-deliver` run in the channel subnets with reserved concurrency set from config; `job-process`, `job-flush`, `housekeeping` and `indexer` have no VPC configuration (section 4, CR-038, Q-691, Q-701).
- [ ] AC4 Every function is `nodejs24.x` on arm64 with its own role; no two functions share a role (REQ-SEC-011).
- [ ] AC5 No policy statement has `Resource: "*"` except allow-listed actions that AWS requires; the test lists them (REQ-SEC-011).
- [ ] AC6 Each queue's visibility timeout is at least six times its consumer's timeout.
- [ ] AC7 The housekeeping function has a 15-minute schedule sending `{ "kind": "every15m" }` and a daily schedule sending `{ "kind": "daily" }` (section 16, WP-311).
- [ ] AC8 The poll schedule group exists, and its execution role can only send to the `ingest` queue (Q-289, REQ-SEC-011).
- [ ] AC9 The indexer reads the table stream with `ReportBatchItemFailures` and an on-failure DLQ, and may only call the domain's HTTP actions (REQ-SRCH-001, section 4).
- [ ] AC10 Every function's environment satisfies `awsAdapterEnvSchema` with `SPUR_RUNTIME=aws` (a test parses each synthesized environment with the schema), and holds no secret value (REQ-ARC-002, REQ-SEC-003).
- [ ] AC11 One test bundles a real entry (`job-process`) with esbuild and checks the bundle loads its handler export without AWS access (REQ-ARC-005).

## Test plan
- Assertion tests for the workers stack per environment; the IAM wildcard helper (reused by WP-602b, WP-602c, WP-603, WP-609); an environment-schema test over every function; one bundling test.

## Out of scope
- The API, `inbound-http`, `job-ingest`, Transfer Family and SES (WP-602b, WP-602c); `migrate` (WP-606); alarms and dashboards (WP-605); analytics (WP-609).
- Changing handler behaviour in `apps/worker` beyond the `poll-channel.ts` entry file. Deploying (Q-690).

## Size
About 1,000 to 1,400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
