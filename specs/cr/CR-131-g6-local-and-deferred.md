# CR-131: Split Gate G6 into G6-local (now) and G6-full on AWS (deferred)

Raised by: Planner (gate change) · Date: 2026-12-30 · Status: approved by the spec owner
on 2026-12-30, with Q-1092, Q-1093 and Q-1094. The spec owner decided the same day to defer the
full-scale AWS run and to verify locally where possible; this CR sets out how. It does not edit section 17 or section 18, which the spec owner owns.
Frozen contracts: none. This CR changes no code, schema or contract.
Changes: section 17 "Phase gates" (the G6 row, proposed text below); `docs/runbooks/g6-verification.md`
(a note at the top and a "Local equivalent" line in each step; the steps themselves do not change);
a new gate report, `specs/gates/G6-local-report.md`, written later by a gate-report run.
Spec refs: section 16 (NFR-01 to NFR-13); section 17 "Test layers", "Holdout scenarios", "Phase
gates" (G6, G7); section 18 P6 (WP-601 to WP-610) and the phase diagram; section 20 D-04, D-05;
Q-690, Q-705, Q-840, Q-844, Q-860, Q-861, Q-867; CR-065; `docs/runbooks/g6-verification.md`;
`docs/benchmarks/README.md`; `docs/security/v1-review.md`
Questions raised: Q-1092, Q-1093, Q-1094.

## Problem

Gate G6 (section 17) is "Holdout set D: 100% critical, 98% overall; NFR load and chaos results
within target; security review signed off". The G6 checklist (`docs/runbooks/g6-verification.md`,
WP-608c) has 19 steps, G6-01 to G6-19. Every one of them needs a real AWS account.

Running the checklist is estimated at **$1,000 to $2,500**. Most of that is two steps of G6-10:

- the NFR-01 steady load, 116 files a second for 24 hours (about 10 million files);
- the NFR-02 burst, 1,000 files a second for 15 minutes, against a staging environment sized for it.

There are no production tenants (no real traffic, no customer waiting for v1.0), and no budget for
that spend. So G6 cannot close as written. But most of what G6 protects is behaviour of Spur's own
code, and the local compose stack can exercise that code with free stand-ins for the AWS services:

| AWS service | Local stand-in (`docker/compose.yaml`) |
| --- | --- |
| Aurora PostgreSQL, RDS Proxy | `postgres` (17) |
| DynamoDB | `dynamodb-local` |
| OpenSearch Service | `opensearch` (single node, 512 MB heap) |
| S3 | `s3` (Versity S3 Gateway, POSIX backend, no versioning configured) |
| SQS | `elasticmq` |
| Cognito | `mock-oauth2-server` |
| SES | `mailpit`, `greenmail` |
| Transfer Family (SFTP, AS2) | `sftp`, `ftp`, the AS2 folder stub |
| Partners | `partner-simulator` (RetailCo, BigBox, FlatFile Inc, Chaos Partner) |
| Lambda, API Gateway, CloudFront, WAF, EventBridge, Firehose, Glue, Athena, CloudWatch, X-Ray, KMS, IAM, CUR, Budgets | none: the API and worker run as Node processes (`pnpm dev`), or inside the holdout runner |

A stand-in proves that Spur's code behaves correctly against the same protocol. It does not prove
anything about the AWS service: its limits, IAM and KMS policies, throughput, cost, or how
CloudFormation deploys it. This CR keeps those two kinds of evidence apart.

## Proposed change

### 1. Two parts

**G6-local** is done now, on the local compose stack, on one commit of `main`. It needs no AWS
account and costs nothing. A gate-report run writes `specs/gates/G6-local-report.md` (section 6).

**G6-full** is the AWS part: the checklist steps, or parts of steps, that only a real account can
check. It is deferred, not waived. Its evidence is the G6 report the checklist already describes
(`docs/benchmarks/g6-report-<date>.md`), on the release candidate build.

**Trigger for G6-full.** G6-full starts when the first of these happens:

1. a first real tenant commits to production traffic (a signed agreement or letter of intent with a
   go-live date);
2. the spec owner approves a deployment budget of at least $2,500 for the verification;
3. AWS startup credits (or similar) that cover that amount are granted to the account.

Whatever the trigger, **no real tenant goes live and no `prod` release is approved before G6-full
passes.** If the trigger is a tenant, G6-full runs before its go-live date, not after.

### 2. Every checklist step in one of three groups

The groups:

1. **Fully checkable locally.** The step's expected result is a property of Spur's code, and the
   local stack exercises it end to end through the same public interface. What remains on AWS is
   only that the same code is deployed, which G6-02 covers.
2. **Partly checkable locally.** The local run proves part of the expected result. The table says
   which part, and what stays for G6-full.
3. **AWS-only, deferred.** Nothing local checks the expected result. Where an offline check
   already exists (a CDK assertion test, for example), it is named, but it is not counted as
   evidence for the step.

| Step | Group | Local command or test | What the local run proves | What only AWS can prove (G6-full) |
| --- | --- | --- | --- | --- |
| G6-01 Preconditions | 2 Partly | `git log origin/main --oneline \| grep WP-608e` (merged: `d9c83d36`, `44ba433b`); `grep -n '\.invalid' infra/cdk/src/config/*.ts` lists the placeholders | WP-608e (Q-862) is in the build under test | Real values for the Cognito domain and zone (Q-776), `mailSender` (Q-730) and `alarmEmails`. These need a registered domain and a verified SES sender, and only matter for a deploy, so they wait for G6-full |
| G6-02 Deploy to test (WP-601) | 3 Deferred | Offline only, not evidence: `pnpm --filter @spur/infra-cdk test` and `pnpm --filter @spur/infra-cdk synth -c env=test` (synth needs no credentials) | Nothing about a deploy. The templates synthesize, which CI already checks | Every `spur-test-*` stack reaches `CREATE_COMPLETE`, migrate runs first, the egress addresses |
| G6-03 Sign-in and sign-out (WP-603b) | 2 Partly | `pnpm test:e2e:stack` (journeys sign in through `mock-oauth2-server`; `4-mfa-policy.spec.ts`); `apps/web/e2e/shell.spec.ts` "REQ-WEB-001 WP-603b AC8 sign-in and sign-out ..."; `apps/api/test/user-email.int.test.ts` (REQ-SEC-013) | The console's code grant, callback and logout handling against an OIDC stand-in; a user with an unverified email gets no email in the API | Cognito accepting `client_secret_post`; the hosted `/logout` ending the Cognito session; a federated provider on the real pool |
| G6-04 Port contracts on AWS (WP-604) | 2 Partly | `pnpm --filter @spur/adapters-local test:contract`; `pnpm --filter @spur/adapters-aws test:int` (the AWS adapters against DynamoDB Local, ElasticMQ, the local S3 server and OpenSearch) | Each port's contract holds for the local adapters, and the AWS adapters' code paths work against protocol-compatible stand-ins | Real AWS behaviour: IAM and KMS grants, Secrets Manager, SES, EventBridge Scheduler, Cognito admin calls, service limits. `test:aws` skips without `SPUR_AWS_TEST_ACCOUNT`, and a skip is not a pass |
| G6-05 Alarms and tracing (WP-605) | 2 Partly | On `pnpm dev`, send one inbound file and check that each stage's structured log line carries the same `traceId` (REQ-CON-008); offline, not evidence: `infra/cdk/test/observability.test.ts`, `tracing.test.ts` | One inbound file is one trace across its stages, as far as Spur's code passes `traceparent` on | Q-810 (CloudWatch accepts the metric math alarm), Q-811 (the ADOT layer exists; X-Ray shows the trace), Q-812 (the alarm reaches email through the encrypted topic; a failed rule delivery lands in the EventBridge DLQ) |
| G6-06 Tag to staging, then prod (WP-606) | 3 Deferred | None. The deploy workflow stays off (`SPUR_DEPLOY_ENABLED` unset) | Nothing | The tag deploys staging, waits for the prod reviewer, attaches the SBOM; the prod release itself |
| G6-07 Bundle round trip (WP-607) | 1 Fully | `pnpm --filter @spur/cli test:int` ("AC1 AC9 WP-720 AC4 REQ-API-009 push with the hash applies, waits for the run to end ok, and a second diff is empty", and the AC1 to AC3 tests); by hand on `pnpm dev`, `spur config pull`, `diff` and `push --expect-hash` from one tenant to a second tenant with its own admin key | The push applies exactly the previewed changes, its import run ends `ok`, and a second `diff` is empty, between two isolated tenants through the public CLI and API | Only that the deployed API serves the same code (G6-02). The optional smoke test (section 4) can repeat it between two deployed tenants |
| G6-08 Staging trusts the runner's documents (Q-867) | 2 Partly | `pnpm --filter @spur/infra-cdk test` (`api.test.ts` pins staging to three persisted-document files and prod to two); compare `git log -1 -- tools/holdout-runner/persisted-documents.json` with the commit under test | The templates list the right documents per environment, and the runner's manifest matches the build | That the deployed staging and prod functions carry those variables, from a commit with the current manifest. Locally the runner hosts its own API from source, so the question does not arise |
| G6-09 Holdout set D (WP-608d to WP-608i) | 2 Partly | Run by the holdout set's owner in a separate session (builders never see scenarios): `spur-holdout check --scenarios <set D root> --set D` with the default `--target local`, then `run ... --set D --concurrency 2 --report set-d-local.json` | Every set D scenario that the local target can run, against the compose twins; pass rates as in section 17 over those scenarios (Q-1093) | The scenarios `check` says cannot run locally (for example AS2 through Transfer Family, archive reads through the payload bucket's KMS key, `s3` channels on the twin IAM user); the whole set on staging, through API Gateway, Cognito and the deployed twins, at 100% critical and 98% overall |
| G6-10 NFR load (WP-608) | 2 Partly | The scaled-down runs in section 3: `pnpm load` steady and burst, `seed-index`, `queries`, `file-size`, `report` (`Target: local`) | Correctness and stability under sustained load: no failed request, no lost file, every accepted file sent, no DLQ message, latency and query times at a small rate and a small index, the 50 MB cap on the folder and S3 paths (NFR-06) | Throughput (NFR-01, NFR-02 at design rate), NFR-03 at design rate and peak, NFR-04 over 900 million documents, NFR-05 (`IndexLagSeconds` from CloudWatch), NFR-11 (Lambda `InitDuration`), the 4 MiB `http-in` front-door cap (Q-693) |
| G6-11 Full-scale chaos levers (WP-608b, Q-861) | 2 Partly | `SPUR_CHAOS_FILES=100 pnpm --filter @spur/worker test:int -- test/chaos/` (duplicate deliveries, killed workers, twins that drop and slow down); during the local steady run, a repeated send and the slow partner (section 3, step 5) | NFR-08 and NFR-09 in Spur's code: every file sent once, no duplicate artifact, re-receipts refused as `DUPLICATE_FILE`, no DLQ message, the backoff schedule | The levers that act on AWS: `throttle` (Lambda reserved concurrency) and `redrive` (SQS message move); a few hundred files per run on staging; the levers refuse any `--env` but `test` and `staging` |
| G6-12 Write units within the ceiling (Q-860) | 2 Partly | The write-unit assertions in `apps/worker/test/chaos/` (part of the G6-11 run) and `pnpm --filter @spur/engine test` (the budget tests in `packages/engine/test/budget`) | The engine's write count, metered with DynamoDB's per-kilobyte and transaction rules, stays within REQ-TRK-002 and the per-kill allowance | `ConsumedWriteCapacityUnits` on the real base table, net of an idle baseline, against the `per-run` ceiling. DynamoDB Local does not meter capacity |
| G6-13 Analytics (WP-609) | 3 Deferred | Offline only, not evidence: `infra/cdk/test/analytics.test.ts` | Nothing; there is no local Firehose, Glue or Athena | Firehose's type conversion and routing, the Iceberg tables, Athena's partition pruning, the named query |
| G6-14 Tag activation and CUR (NFR-10) | 3 Deferred | None | Nothing | Tag activation is an account action; the CUR export writes to the SSE-KMS bucket; the `resource_tags` names (Q-869) |
| G6-15 Daily cost report (NFR-10) | 2 Partly | `pnpm --filter @spur/cost-report test` (fixture Athena rows: exact decimal totals, the per-component breakdown, a day with no documents, malformed rows); `node tools/cost-report/src/cli/spur-cost.ts daily --env staging --date <day> --dry-run` prints the queries and opens no AWS client | The report's arithmetic and output, and the exact queries it would run | Real cost figures from the CUR for a load-run day, which are the input to G6-16 and to D-04 |
| G6-16 Budget fixed and armed (NFR-10) | 3 Deferred | Offline only, not evidence: `infra/cdk/test/cost.test.ts` (no budget without a config value; with one, it notifies the alarm topic) | Nothing; the amount comes from G6-15's real figure | The budget exists in the account with the decided amount |
| G6-17 Script benchmark on Lambda | 2 Partly | Step 6 of the step: `pnpm --filter @spur/script-runtime test` three times in a row during the local steady run (section 3); the existing local benchmark `docs/benchmarks/scripts.md` (G2) | The escape suite and timing tests are stable under load on this machine | REQ-SCR-014 measured on a 1,024 MB arm64 Lambda, `scripts-lambda.md`, and the D-05 decision (Q-1094) |
| G6-18 Restore drill (NFR-12) | 2 Partly | On the compose `postgres`: `pg_dump -Fc` of the `spur` database after a load run, `pg_restore` into a new database, check a known artifact's configuration rows; time it | A logical backup of the configuration database restores and holds the data written before it | Aurora point-in-time restore, DynamoDB point-in-time restore (DynamoDB Local has none), restoring an S3 noncurrent version (the local S3 server has versioning off), 35-day retention in prod, the restore times |
| G6-19 Security review signed off | 2 Partly | The reviewer reads `docs/security/v1-review.md`; `pnpm --filter @spur/infra-cdk test` (`g6-docs.test.ts` checks that every REQ-SEC row's cited tests exist) and `iam-audit.test.ts` | Every REQ-SEC row's code-level evidence; the reviewer can sign the code-level part, listing the account-level rows as open | The account-level checks the review requires (G6-05, G6-08, G6-14), and a final sign-off on the release candidate |

**Counts:** fully checkable locally 1 (G6-07); partly checkable locally 13 (G6-01, G6-03, G6-04,
G6-05, G6-08, G6-09, G6-10, G6-11, G6-12, G6-15, G6-17, G6-18, G6-19); AWS-only, deferred 5 (G6-02,
G6-06, G6-13, G6-14, G6-16).

The chaos levers of the checklist ("Chaos levers on staging"), lever by lever:

| Lever | Local equivalent | Group |
| --- | --- | --- |
| `throttle` | None: it sets Lambda reserved concurrency. The killed-worker tests cover work stopping mid-flight in Spur's code | Deferred |
| `duplicate-file` | The CLI refuses `--env local`. Instead, repeat one intake with the same `--seed`: the same files with the same `Idempotency-Key` (section 3, step 5); and `duplicate.int.test.ts` | Partly |
| `slow-partner` | The same request the lever sends, to the local simulator: `curl -X POST http://127.0.0.1:4980/runs -H 'content-type: application/json' -d '{"personas":["chaos"],"seed":"g6-local"}'` | Partly (the twin is local, so network distance is not tested) |
| `redrive` | None: it uses SQS `StartMessageMoveTask`. The local bar is no DLQ message at all, so there is nothing to redrive | Deferred |

### 3. Scaled-down load on the local stack

The local runs check **correctness and stability under load**. They do not measure AWS throughput,
and their rates say nothing about NFR-01 or NFR-02 at design rate. The machine has 22 GB of RAM,
is shared, and runs factory agents (the factory caps test-running agents, and systemd-oomd has
killed the session once at about 16.6 GB used). So:

- Run the load only when **no other test-running agent is active**. Before each run, check
  `free -g`: at least 6 GB available. Stop the run if it drops below 3 GB.
- Use `pnpm dev` (one API process, one worker) on the compose stack. Do not run the holdout set,
  the integration suite or the e2e suite at the same time.

The runs, in order. Each gets a new `--seed`. The tenant needs the generator's partners
(`LOADP0000` to `LOADP0009`, recipient `SPUR`), as on staging.

1. **Smoke**, as in `docs/benchmarks/README.md` "Locally": `--rate 2 --duration 30`.
2. **Steady (stands in for NFR-01)**: `pnpm load --channel http --url http://127.0.0.1:4000/inbound/<tenant>/<channel> --api-key <key> --rate 5 --duration 600 --seed g6l-steady --summary steady.json`
   (3,000 files in 10 minutes).
3. **Burst (stands in for NFR-02)**: the same with `--rate 20 --duration 120 --seed g6l-burst --summary burst.json`
   (2,400 files in 2 minutes), at a different time from the steady run, so the windows do not
   overlap. If the sends fall behind, that is recorded, not a failure; the bar is that the backlog
   drains within `--drain` (900 s) with nothing lost.
4. **Query mix (stands in for NFR-04)**: `pnpm load seed-index --tenant-ids <tenant> --docs 50000 --days 90`,
   then `pnpm load queries ... --rate 4 --duration 60 --summary queries.json`.
5. **Duplicates, slow partner and scripts under load**: during a second steady run of 10 minutes
   at `--rate 5`:
   - after 2 minutes, re-run 30 seconds of the steady run with its first run's `--seed`, so the
     same files arrive again with the same `Idempotency-Key`;
   - after 4 minutes, start the slow partner (the `curl` in section 2);
   - from the start, run `pnpm --filter @spur/script-runtime test` three times in a row (G6-17
     step 6).
6. **File size (NFR-06)**: `pnpm load file-size --tenant <tenant> --channel folder --folder <inbound folder>`,
   and the same on `--channel s3`.
7. **DLQ depths**: read each job queue's `-dlq` on ElasticMQ after the drain, as
   `{"ingest": 0, "process": 0, "flush": 0, "deliver": 0}` in `dlq.json`.
8. **Report**: `pnpm load report --tenant <tenant> --steady-run <from>/<to> --steady steady.json --burst-run <from>/<to> --burst burst.json --queries queries.json --dlq dlq.json --file-size file-size.json --machine "<host, shared, 22 GB>"`.
   It writes `docs/benchmarks/load-local-<date>.md`, which says `Target: local` and
   `G6 evidence: no`.

An optional **soak**, only on an otherwise idle machine: `--rate 2 --duration 3600` (7,200 files),
watching the API and worker resident memory every 5 minutes for growth.

**How to read the local report.** `spur-load report` judges each NFR against section 16, so on a
local run NFR-01 and NFR-02 always fail on rate and duration ("ran 600 s, not 24 h", "432000 a
day", "20 a second"). Those problems are expected and do not count. G6-local passes the load when:

- no request failed and no accepted file is missing from tracking or unsent (the report's loss
  checks);
- every DLQ count is 0;
- NFR-03 p95 on the steady run is under 30 seconds, and NFR-04 p95 is under 500 ms on the 50,000
  document index. A miss at these small figures is a real problem; a pass says nothing about design
  rate or a 900-million-document index;
- NFR-06 passes on the folder and S3 paths;
- the repeated files are refused as repeats (or `DUPLICATE_FILE`) and nothing is sent twice; the
  slow partner's files are all sent;
- the three script-runtime runs pass;
- the API and worker processes neither crashed nor restarted.

NFR-05 and NFR-11 are not measured locally: they come from CloudWatch.

### 4. Optional middle step: a short AWS smoke test

**Optional, and not part of G6-local.** If the spec owner wants early warning of deploy problems
before G6-full, an operator can run a smoke test of a few hours on one small environment, at
roughly **$5 to $20**:

1. Fill the `test` placeholders (G6-01) for one environment, or use a domain the owner already has.
2. Deploy `test` (G6-02). Its committed config is already small: two NAT gateways, Aurora
   Serverless at 0.5 to 4 ACU, two `t3.medium.search` nodes, and `removalPolicy: 'destroy'`.
3. Run G6-03 (sign-in and sign-out), G6-04 (`test:aws`), the parts of G6-05 that need no waiting,
   and a 10-minute intake at `--rate 5`.
4. `pnpm exec cdk destroy --all -c env=test ...` the same day. Check afterwards that nothing is
   left that costs money: hosted zones, KMS keys pending deletion, log groups, snapshots, and any
   Elastic IP. A Route 53 hosted zone is charged for the month once it exists for more than 12
   hours.

The smoke test's results go into a short note under `docs/benchmarks/`. They are early warning
only. G6-full repeats these steps on its own release candidate build; the smoke test does not
satisfy any G6-full step.

### 5. What G6-local unlocks, and what stays gated

G6 gates v1.0 (section 18: "G6 holdout D, load, security: v1.0") and, in the phase diagram, P7. P7
and P8 were already planned and built before G6 closed (section 18: "Planning started before G6
closed").

**G6-local, once its report is merged, records:**

- P6's build work as complete and verified locally; WP-608's measured NFRs as "measured locally"
  for correctness, with throughput not measured;
- that P7 and P8 work continues on a locally verified P6 base;
- the G7 conditions that the local stack can check, which G7 measures as before (Q-1094).

**Until G6-full passes, these stay gated (Q-1092):**

- any `v1.0.0` tag, any release tag that would deploy, turning on `SPUR_DEPLOY_ENABLED`, and
  approving the `prod` environment;
- onboarding any real tenant;
- the section 16 claim that its targets are confirmed in Phase 6 (they stay "design targets");
- D-04 (stays at the default, Lambda with SQS batching), D-05 (stays at the default, QuickJS,
  backed only by the G2 local benchmark) and the NFR-10 budget amount (no budget exists, as the
  committed config has none) (Q-1094);
- the security review's final sign-off on the release candidate;
- G7's staging conditions: holdout set D re-run on staging, and the synchronous translate p95 on
  staging (Q-1094).

### 6. Evidence: `specs/gates/G6-local-report.md`

Not written now. A gate-report run writes it after the local checks, in the format of the earlier
gate reports (`specs/gates/G5-report.md`), with:

- a header: prepared by, date, commit, spec refs (this CR, section 17 G6, the checklist);
- "The gatekeeper decides. You approve Gate G6-local by merging this PR.";
- a recommendation (GO or NO-GO) and a pass-condition table for the G6-local conditions below, each
  **Met** or **Not met** with evidence;
- a table of all 19 steps: group, the local command run, the result, the evidence, and what remains
  for G6-full, copied from section 2;
- the load runs: machine, free memory before each run, rates, durations, files sent, and the
  committed `docs/benchmarks/load-local-<date>.md`;
- the chaos suite summary with `SPUR_CHAOS_FILES`, and the lever substitutes;
- holdout set D on the local target: the `check` output (how many scenarios cannot run locally)
  and the pass rates over the runnable ones, by scenario name and symptom only;
- the restore drill's commands, times and check;
- the automated checks on the commit (`pnpm verify`, `test:int`, CI on `main`), flakes seen, and
  follow-ups;
- a "Deferred to G6-full" section listing every group 2 and group 3 item's AWS part, so G6-full
  starts from it.

**G6-local pass conditions:**

1. `pnpm verify` and the integration suite pass on the commit; CI on `main` is green.
2. Holdout set D on `--target local`: 100% of the runnable critical scenarios and at least 98% of
   the runnable scenarios pass; the not-runnable count is reported (Q-1093).
3. The scaled-down load passes as section 3 says.
4. The chaos suite passes with `SPUR_CHAOS_FILES=100`, write units within budget included.
5. The G6-07 round trip passes; the G6-18 local restore holds the data.
6. The security reviewer signs the code-level part of `docs/security/v1-review.md`, listing the
   account-level rows as open for G6-full.

### 7. Proposed spec text

Section 17 "Phase gates", G6 row, to read:

> | G6 | In two parts (CR-131). **G6-local**, on the local stack: holdout set D on the local target,
> 100% critical and 98% overall of the scenarios it can run; scaled-down NFR load with no loss, no
> failed request and no DLQ message; the chaos suite; the security review signed for its code-level
> rows. **G6-full**, on AWS, deferred until a first real tenant, an approved budget or credits:
> holdout set D on staging, 100% critical, 98% overall; NFR load and chaos results within target;
> security review signed off. v1.0 is released only after G6-full. |

Section 18's phase diagram and the WP-608 row stay as they are; the G6 node reads as G6-full.

### 8. Follow-ups (for the P7 backlog, not planned here)

- Versioning on the local S3 server, so the G6-18 noncurrent-version restore can be drilled
  locally.
- An `--env local` mode for `spur-load chaos duplicate-file` and `slow-partner`, so the local run
  uses the same commands as staging.
- The `per-run` write-unit ceiling as a check in code, measured on the compose stack (already a
  WP-608c follow-up).

## Decision points for the spec owner

1. Approve the split and the trigger (section 1).
2. Approve the three-way grouping (section 2), in particular G6-07 as the only fully local step.
3. Approve the local load rates and the pass reading (section 3).
4. Decide whether to run the optional smoke test (section 4).
5. Answer Q-1092 to Q-1094.

## Decision

Approved by the spec owner on 2026-12-30, as proposed: the split and its trigger, the
three-way grouping, the local load rates and pass reading, and the readings of Q-1092, Q-1093 and
Q-1094. The optional smoke test (section 4) stays optional. Section 17's G6 row is to be updated
with the text in section 7.

## Sources consulted

This repository only: `AGENTS.md`; `specs/sections/16-*`, `17-*`, `18-*`, `20-*`;
`docs/runbooks/g6-verification.md`; `docs/benchmarks/README.md`; `docker/compose.yaml`;
`tools/load-generator` (CLI, chaos levers, report); `tools/holdout-runner/README.md`;
`tools/cost-report`; `infra/cdk` (configs, README, tests); `apps/worker/test/chaos`;
`specs/gates/G5-report.md`; CR-065, CR-091.
