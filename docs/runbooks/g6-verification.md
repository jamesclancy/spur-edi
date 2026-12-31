# G6 verification checklist

> **Deferred (CR-131, 2026-12-30).** The spec owner deferred the AWS run of this checklist
> (G6-full) until a first real tenant, an approved deployment budget or startup credits. G6 is now
> in two parts: **G6-local**, on the local compose stack now, and **G6-full**, these steps on AWS
> later. Each step below has a "Local equivalent" line; the full grouping, the scaled-down load and
> the pass conditions are in [CR-131](../../specs/cr/CR-131-g6-local-and-deferred.md). A local run
> is never G6-full evidence. The steps themselves are unchanged.

Every step of Gate G6 that needs a real AWS account (Q-690). Builders and CI stay offline: no
pull request workflow holds AWS credentials, and none runs a step below
(`infra/cdk/test/g6-docs.test.ts` checks the workflows). A person with credentials for the named
account runs each step, in order, and puts the evidence into the G6 report: a pull request that
adds `docs/benchmarks/g6-report-<date>.md` with each step's result, links or attachments, and the
signed-off [security review](../security/v1-review.md).

Roles: the **operator** has deploy and read credentials for `test` and `staging` (never `prod`
for anything but the release in G6-06); the **spec owner** decides and signs; the
**security reviewer** signs [the review](../security/v1-review.md).

Rules for every step:

- Run the dry run first where a command has one (`--dry-run`), and keep its output as evidence.
- Use test or staging credentials only, except the prod release in G6-06. The load generator,
  the chaos levers and the holdout runner refuse production names (`spur-prod-…`) themselves.
- A step that fails stops G6: record the failure, open an issue or question, and do not go on to
  steps that depend on it.

## Steps

### G6-01 Preconditions: WP-608e merged, placeholders replaced

- **Local equivalent** (CR-131): partly. `git log origin/main --oneline | grep WP-608e`; the placeholder values wait for G6-full.
- **Command**: `git log origin/main --oneline | grep WP-608e`; then check the committed configs
  (`infra/cdk/src/config/<env>.ts`) for `.invalid` placeholders the first deploy needs real values
  for: the Cognito domain prefix and zone (Q-776), `mailSender` (Q-730), `alarmEmails`.
- **Who**: operator, with the spec owner for the config values.
- **Expected**: WP-608e, the engine fix for Q-862 (a worker killed mid-receive and a re-sent file
  sent the documents twice), is merged before G6; every G6 run below uses a build that contains
  it. The configs name real domains and a verified sender.
- **Evidence**: the merge commit of WP-608e and the config commit, in the G6 report.

### G6-02 Deploy to the test account (WP-601)

- **Local equivalent** (CR-131): none (deferred). Offline synth and the CDK tests are not a deploy.
- **Command**: as `infra/cdk/README.md` ("Deploying to the test account"):
  `pnpm exec cdk bootstrap aws://<test-account-id>/<region> -c env=test -c account=<id> -c region=<region> -c azs=<az1>,<az2>`
  then `pnpm exec cdk deploy --all -c env=test -c account=<id> -c region=<region> -c azs=<az1>,<az2>`.
- **Who**: operator.
- **Expected**: every `spur-test-*` stack reaches `CREATE_COMPLETE`; migrate runs before the code
  stacks. Record the `EgressAddresses` output of `spur-test-network`.
- **Evidence**: the stack list with statuses (`aws cloudformation list-stacks`), the egress
  addresses.

### G6-03 Sign-in and sign-out on the deployed pool (WP-603b)

- **Local equivalent** (CR-131): partly. `pnpm test:e2e:stack` and `apps/web/e2e/shell.spec.ts` against `mock-oauth2-server`; the Cognito parts wait for G6-full.
- **Command**: open the console URL of `spur-test-web`; sign in with a user of the pool, then sign
  out; repeat with a federated provider if one is configured.
- **Who**: operator.
- **Expected**: sign-in works (section 18 "sign-in works in test account"); Cognito accepts the
  console's `client_secret_post` token request; sign-out ends the Cognito session (the hosted
  `/logout` with `client_id` and `logout_uri`), so the next sign-in asks for the password again.
  A user whose email is not verified gets no email in the API (REQ-SEC-013).
- **Evidence**: screenshots or a short screen recording; the user pool id.

### G6-04 Port contract suites on AWS (WP-604)

- **Local equivalent** (CR-131): partly. `pnpm --filter @spur/adapters-local test:contract` and `pnpm --filter @spur/adapters-aws test:int` against the compose stand-ins; real AWS waits for G6-full.
- **Command**: `SPUR_AWS_TEST_ACCOUNT=<id> SPUR_AWS_TEST_*=... pnpm --filter @spur/adapters-aws test:aws`
  (the variables are listed in `packages/adapters-aws/test/aws/run.ts`).
- **Who**: operator.
- **Expected**: every AWS adapter's port contract suite passes against the test account (section
  18 WP-604). Without `SPUR_AWS_TEST_ACCOUNT` the command skips; that is not a pass.
- **Evidence**: the Vitest summary.

### G6-05 Alarms and tracing (WP-605, Q-810, Q-811, Q-812)

- **Local equivalent** (CR-131): partly. One file on `pnpm dev` carries one `traceId` through every stage's log; Q-810 to Q-812 wait for G6-full.
- **Command**: in the test account: `aws cloudwatch describe-alarms --alarm-name-prefix spur-test-`;
  `aws cloudwatch set-alarm-state --alarm-name spur-test-dlq-messages-<queue> --state-value ALARM --state-reason "G6 test"`;
  send one inbound file and open its `traceId` in X-Ray; make one EventBridge rule delivery fail
  (point a test rule at a function that is throttled to 0, then restore it).
- **Who**: operator.
- **Expected**: Q-810: the error-rate alarm (metric math over Metrics Insights queries) was
  accepted by the deploy and shows a state. Q-811: the ADOT layer
  `aws-otel-nodejs-arm64-ver-1-30-2:6` exists in the region and one inbound file shows as one
  trace across its stages. Q-812: the test alarm reaches a subscribed email address through the
  encrypted topic, and the failed rule delivery lands in `spur-test-inbound-events-dlq`.
- **Evidence**: the alarm list, the email, the trace screenshot, the DLQ message count.

### G6-06 Tag to staging, then prod with approval (WP-606)

- **Local equivalent** (CR-131): none (deferred). The deploy workflow stays off.
- **Command**: set the repository variable `SPUR_DEPLOY_ENABLED` and the OIDC roles as
  `docs/runbooks/deploy.md` says; push a tag `v1.0.0-rc.<n>`; approve nothing yet. After G6 is
  signed off, tag `v1.0.0` and approve the `prod` environment.
- **Who**: operator; the spec owner approves `prod`.
- **Expected**: the tag deploys `staging` (migrate first, then every stack) and waits for the
  required reviewer before `prod`; the deploy job's CycloneDX SBOM artifact is attached
  (REQ-SEC-010).
- **Evidence**: the workflow run links and the SBOM artifact name.

### G6-07 Bundle round trip between accounts (WP-607)

- **Local equivalent** (CR-131): full. `pnpm --filter @spur/cli test:int`, or pull, diff and push between two tenants on `pnpm dev`.
- **Command**: with an admin API key of a `test` tenant:
  `spur config pull --api <test API>/graphql --all --out test.zip`; with a key of the matching
  `staging` tenant: `spur config diff --api <staging API>/graphql test.zip`, then
  `spur config push --api <staging API>/graphql test.zip --expect-hash <hash from diff>`.
- **Who**: operator.
- **Expected**: the push applies exactly the previewed changes and its import run ends `ok`; a
  second `diff` shows no changes (section 18 WP-607).
- **Evidence**: the two diff outputs and the run id.

### G6-08 Staging trusts the holdout runner's documents (Q-867)

- **Local equivalent** (CR-131): partly. `infra/cdk/test/api.test.ts` pins the documents per environment; the deployed functions wait for G6-full.
- **Command**: `aws lambda get-function-configuration --function-name spur-staging-api --query Environment.Variables.SPUR_PERSISTED_DOCUMENTS`,
  and the same for `spur-prod-api` once prod is deployed.
- **Who**: operator.
- **Expected**: staging lists `/var/task/persisted/web.json`, `/var/task/persisted/cli.json` and
  `/var/task/persisted/holdout-runner.json`; prod lists only the first two
  (`infra/cdk/test/api.test.ts` pins both). Run this before set D. The staging API must be deployed
  from a commit whose `tools/holdout-runner/persisted-documents.json` is the runner's current one:
  WP-608g added the operator actions, `runs` and the channel health fields, so an API deployed
  before it refuses those documents (`BAD_USER_INPUT`) and set D's actions and reads fail. Compare
  the deployed commit with the runner's (`git log -1 -- tools/holdout-runner/persisted-documents.json`).
- **Evidence**: both outputs.

### G6-09 Holdout set D on staging (WP-608d, WP-608f, WP-608g, WP-608h, WP-608i)

- **Local equivalent** (CR-131): partly. Set D on the local target, runnable scenarios only (Q-1093); the rest and the staging run wait for G6-full.
- **Command**: first `spur-holdout check --scenarios <set D root> --set D --target aws --target-config staging-target.yaml`,
  which runs nothing and lists each scenario the target cannot run, with its reason. Fix the config
  or the twins until it prints `0 of <n> scenarios cannot run on target aws`, then
  `spur-holdout run --scenarios <set D root> --set D --target aws --target-config staging-target.yaml --report set-d.json`
  (the config file is described in `tools/holdout-runner/README.md`, "The aws target"; it names
  twin passwords and the `s3` twin keys only as `{ env }` or `{ file }` references, so export the
  variables or place the files outside the checkout first). The runner user exists in the staging
  pool and has signed in once; the twins the config names are deployed. For archive reads
  (WP-608g, Q-884) the config names the payload bucket as `archives`, and the operator's role has
  the S3 and KMS permissions the runner README lists ("Operator permissions"). For `s3` channels,
  the twin bucket and its IAM user exist (below) and the config names the bucket and the user's key
  in `twins.s3`.
- **Precondition, partner simulator version** (WP-717). The staging HTTP twin runs a partner
  simulator that includes WP-717: it takes `?path=` on `/_captures/behaviour`, and the runner sets
  every status fault on the channel's exact path with it. An older simulator answers `400`, and
  each set-D status fault fails with `channel <code>: the HTTP twin refused an exact-path status
  fault (the partner simulator may predate WP-717)`. Redeploy the simulator from main first; the
  runner has no prefix fallback.
- **Precondition, `s3` twin credentials** (once per staging environment, by a person with IAM rights
  in the staging account; CR-065 Amendment 1, Q-704, Q-884 as corrected). Staging's `s3` adapter
  uses only a channel's own credentials, never the worker role, so the twin bucket has no bucket
  policy for the worker role (delete one an earlier provisioning added:
  `aws s3api delete-bucket-policy --bucket <twin bucket>`). Instead:
  1. The twin bucket, for example `spur-staging-holdout-twin` (never a `spur-prod-` name), with
     Block Public Access on and default encryption SSE-S3, so the twin user needs no KMS key:
     `aws s3api create-bucket --bucket <twin bucket> --region <region> --create-bucket-configuration LocationConstraint=<region>`,
     `aws s3api put-public-access-block --bucket <twin bucket> --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true`
     (in `us-east-1`, leave out `--create-bucket-configuration`).
  2. The IAM user, limited to the twin bucket and nothing else (REQ-SEC-011):
     `aws iam create-user --user-name spur-staging-holdout-s3-twin --tags Key=spur:env,Value=staging Key=spur:component,Value=holdout`,
     then `aws iam put-user-policy --user-name spur-staging-holdout-s3-twin --policy-name twin-bucket-only --policy-document file://twin-bucket-only.json`
     with this document (no console password, no other policy, no group):

     ```json
     {
       "Version": "2012-10-17",
       "Statement": [
         { "Effect": "Allow", "Action": "s3:ListBucket",
           "Resource": "arn:aws:s3:::<twin bucket>" },
         { "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
           "Resource": "arn:aws:s3:::<twin bucket>/*" }
       ]
     }
     ```

     These are the calls an `s3` channel makes: list and get to poll, put and copy to send,
     delete for `postAction` and temporary keys. An IAM user, not a role, because a channel stores
     only an access key id and a secret access key, with no session token.
  3. One access key: `aws iam create-access-key --user-name spur-staging-holdout-s3-twin`. Hand
     it to the operator out of band; the operator puts the id and the secret in environment
     variables or files outside the checkout and names them as `twins.s3.accessKeyId` and
     `twins.s3.secretAccessKey`. The runner refuses a temporary key (`ASIA…`) or the operator's own
     key there, and scrubs both values from its reports.
  Check: `aws iam list-attached-user-policies` and `aws iam list-groups-for-user` for the user list
  none, `aws iam list-user-policies` prints only `twin-bucket-only`, and
  `aws s3api get-bucket-policy --bucket <twin bucket>` answers `NoSuchBucketPolicy`.
- **Precondition, `as2` partner twin** (once per staging environment; WP-608h, Q-884). A person
  provisions the AS2 partner twin in Transfer Family: a partner profile and Spur's local profile
  with their certificates, a partner connector that sends to Spur's AS2 server, Spur's connector
  to a partner AS2 server whose one agreement stores what it receives under the received prefix
  of the received bucket, and the drop bucket the partner connector reads. `twins.as2` of the
  config names them, and the operator's role has the Transfer Family and `iam:PassRole`
  permissions the runner README lists ("Operator permissions").
- **Who**: operator (the holdout set's owner provides the scenarios; builders never see them).
- **Expected**: 100% of critical scenarios and at least 98% overall pass (section 17 G6). A
  scenario that needs something `--target aws` cannot offer fails before its tenant is made, with
  the reason `check` printed. Since WP-608g set D may hold `action` steps, status faults on
  `http-out` channels, `expect.runs`, `expect.channels`, `expect.archives` and `s3` channels, which
  since WP-608i get the twin user's key through `{twin.accessKeyId}` and `{twin.secretAccessKey}`
  (without it staging fails them with `CHANNEL_AUTH`, Q-704); the runner clears every status fault on the HTTP twin when its scenario ends. G6-08 passed first:
  staging trusts `holdout-runner.json`, rebuilt with the operations of WP-608f and WP-608g.
- **Evidence**: the `check` output, `set-d.json` and the printed pass rates (failures by scenario
  and symptom only).
- **Clean-up**: the runner closes each scenario tenant down itself when the scenario ends, also on
  Ctrl-C: its channels are inactive and its API keys revoked. What remains by hand:
  1. Every line of the report's "Clean-up incomplete" section (`cleanup` in `set-d.json`). For each
     scenario listed, sign in to the staging console as the runner user, open the scenario's
     `holdout-*` tenant, switch off any channel still active and revoke any key still listed at
     `/t/<tenant>/admin/api-keys`. For a line `<n> as2 agreement(s) not deleted`, list the
     server's agreements (`aws transfer list-agreements --server-id <Spur's server>`) and delete
     each whose description starts with `spur-holdout` (`aws transfer delete-agreement`): the
     next scenario with an inbound `as2` channel cannot make its own while one is left.
  2. Removing or archiving a tenant is not supported: no GraphQL mutation exists, and `migrate`
     takes only `migrate` and `create-tenant` (Q-698). So close the runner user, which leaves the
     tenants with no usable credential:
     `aws cognito-idp admin-user-global-sign-out --user-pool-id <staging pool id> --username <runner email>`,
     then
     `aws cognito-idp admin-disable-user --user-pool-id <staging pool id> --username <runner email>`.
     Enable it again (`admin-enable-user`) only for a later set D run.
  3. Deactivate the `s3` twin user's key, because copies of it stay in the closed-down scenario
     tenants' secret stores:
     `aws iam update-access-key --user-name spur-staging-holdout-s3-twin --access-key-id <id> --status Inactive`.
     A later set D run makes a new key (step 3 of the precondition) and deletes the old one
     (`aws iam delete-access-key`).

  Evidence: the report with no clean-up section (or each listed line handled), the
  `admin-get-user` output showing `Enabled: false`, and `aws iam list-access-keys` for the twin
  user showing no `Active` key. An operator command that removes `holdout-*` tenants is a
  follow-up.

### G6-10 NFR load runs on staging (WP-608)

- **Local equivalent** (CR-131): partly. The scaled-down runs of CR-131 section 3 (`Target: local`): correctness and stability, not throughput.
- **Command**: the staging steps of `docs/benchmarks/README.md` ("Staging"), in order: seed the
  index, the NFR-02 burst and NFR-01 steady intakes, the query mix, the exports, `pnpm load
  file-size`, and `pnpm load report --target aws --env staging --confirm ...`.
- **Who**: operator.
- **Expected**: the report says `Target: aws (staging)` and `G6 evidence: yes`, and every measured
  NFR passes. The `http-in` front door's body limit: under `aws` the effective cap is 4 MiB
  (4,194,304 bytes, Q-693), so `file-size --channel http` uses `--cap 4194304`, and the 50 MB check
  (NFR-06) runs on `--channel sftp` or `s3`. A 413 on the http file at the cap means the front
  door's body limit is smaller than documented; record it as a failure. Write units are checked
  against the ceiling below (Q-860).
- **Evidence**: `docs/benchmarks/load-staging-<date>.md`, committed with the G6 report.

### G6-11 Full-scale chaos levers on staging (WP-608b, Q-861)

- **Local equivalent** (CR-131): partly. `SPUR_CHAOS_FILES=100` on `apps/worker/test/chaos/`, plus a repeated send and the slow partner during the local load; `throttle` and `redrive` wait for G6-full.
- **Command**: the levers in "Chaos levers on staging" below, during a steady intake.
- **Who**: operator.
- **Expected**: the offline chaos suite stays small on purpose (Q-861); this is the full-scale
  run, with a few hundred files per run on staging. Every accepted file is sent once, none
  missing; the re-sent file's second copy is refused as `DUPLICATE_FILE` (or skipped per the
  channel's policy); every DLQ is empty after the redrive; each throttled function's reserved
  concurrency is back at its configured value; write units within the ceiling (Q-860).
- **Evidence**: the dry-run outputs, the lever times, and the WP-608 report over the window.

### G6-12 Write units within the `per-run` ceiling (Q-860)

- **Local equivalent** (CR-131): partly. The write-unit assertions of the chaos suite and `packages/engine/test/budget`; real consumed capacity waits for G6-full.
- **Command**: for each load or chaos run, `aws cloudwatch get-metric-data` with the `Sum` of
  `AWS/DynamoDB ConsumedWriteCapacityUnits` for the dimension set `TableName=spur-staging-tracking`
  alone, which is the base table. Leave out the series that also carry
  `GlobalSecondaryIndexName`: index writes are outside REQ-TRK-002's budget. Use a 60-second
  period, over the run window plus the drain time.
  - **Separate the run's writes from other writes** on the shared table:
    - run the intake on a dedicated tenant, with no other tenant's traffic, console use or
      `spur config push` on staging in the window;
    - keep the window clear of the daily housekeeping schedule;
    - just before the run, export the same metric for an idle window of the same length, with the
      same channels and schedules enabled (scheduled polls write channel state on a timer), and
      subtract it.
  - Count the run's inbound files, their documents and control numbers from the WP-608 report
    (or from the load generator's file shapes).
- **Who**: operator.
- **Expected**: on routes that merge `per-run`, the run's base-table write units minus the idle
  baseline are at or under the ceiling in the section below; on merge `none` routes, under
  REQ-TRK-002's budget. The dashboard's `WriteUnitsPerDocument` graph shows the table's ratio per
  period, before the baseline is subtracted.
- **Evidence**: both export JSONs (run and idle baseline), the file shapes, and the computed
  ceiling.

### G6-13 Analytics on staging data (WP-609)

- **Local equivalent** (CR-131): none (deferred). No local Firehose, Glue or Athena.
- **Command**: after a load run, in the `spur-staging-analytics` Athena workgroup run the named
  query `daily-documents-by-partner` for the run's day; `aws firehose describe-delivery-stream --delivery-stream-name spur-staging-analytics`.
- **Who**: operator.
- **Expected**: the query returns the run's documents by partner. Firehose converts the ISO
  strings to `timestamptz` and `date`, ignores `destination_table`, accepts the JQ routing query,
  and writes with the environment key (SSE) under the current key policy; CloudFormation's Glue
  `IcebergTableInput` created both Iceberg tables with their partition specs; Athena prunes on the
  `changed_at` range (the bytes scanned for one day are a fraction of the table).
- **Evidence**: the query id, its result row count and bytes scanned.

### G6-14 Cost allocation tag activation and the CUR export (NFR-10)

- **Local equivalent** (CR-131): none (deferred). Account actions only.
- **Command**: tag activation is an account action: in each account,
  `aws ce update-cost-allocation-tags-status --cost-allocation-tags-status TagKey=spur:env,Status=Active TagKey=spur:component,Status=Active`;
  then `aws bcm-data-exports list-exports` and, a day later,
  `aws s3 ls s3://spur-staging-analytics/cost/spur-staging-cur/data/ --recursive | head`.
- **Who**: operator (in the payer account if the accounts are in an organization).
- **Expected**: both tags `Active`; the export `spur-staging-cur` exists and its first Parquet files
  land under `cost/spur-staging-cur/data/BILLING_PERIOD=<yyyy-MM>/`, encrypted with the environment
  key. Q-869: confirm the export service could write to the SSE-KMS bucket with the key policy as
  synthesized, and that `resource_tags` names the tags `user_spur_env` and `user_spur_component`;
  if not, fix the names in `tools/cost-report/src/query.ts` before G6-15.
- **Evidence**: the tag status output and the object listing.

### G6-15 Daily cost report (NFR-10)

- **Local equivalent** (CR-131): partly. `pnpm --filter @spur/cost-report test` and `--dry-run`; real CUR figures wait for G6-full.
- **Command**: `pnpm turbo run build --filter=@spur/cost-report^...`, then
  `node tools/cost-report/src/cli/spur-cost.ts daily --env staging --date <load run day> --dry-run`
  and the same without `--dry-run`, with read credentials for the staging account.
- **Who**: operator.
- **Expected**: the report prints the day's documents, total cost, cost per million documents and
  the cost by `spur:component`. Run it for the steady-run day; that figure is the input to G6-16.
- **Evidence**: both outputs, pasted into the G6 report.

### G6-16 Budget fixed and armed (NFR-10)

- **Local equivalent** (CR-131): none (deferred). The amount comes from G6-15's real figure.
- **Command**: the spec owner fixes the monthly amount from G6-15 (cost per million documents
  times the expected monthly volume, plus headroom); set `cost.monthlyBudgetUsd` in
  `infra/cdk/src/config/<env>.ts` in a pull request; after it deploys,
  `aws budgets describe-budget --account-id <id> --budget-name spur-<env>-monthly-cost`.
- **Who**: spec owner decides; operator deploys and checks.
- **Expected**: the budget exists with the amount, filtered on `spur:env`, and notifies the alarm
  topic on actual and forecast cost over 100%. Without the config value no budget exists (the CDK
  test pins both).
- **Evidence**: the config pull request and the `describe-budget` output.

### G6-17 Script benchmark on a 1,024 MB arm64 Lambda (WP-610, REQ-SCR-014, D-05)

Opt-in and human-run, in the test account (Q-690 decision). It is not a CI job, and no P6 work
package builds it: these commands are the whole step.

- **Local equivalent** (CR-131): partly. Step 6 (escape suite and timing tests three times under the local load); the Lambda benchmark and D-05 wait for G6-full.
- **Command**:
  1. Bundle the Lambda entry with the QuickJS sandbox files, as the deployed functions are:
     `node --input-type=module -e "import { bundleEntry } from './infra/cdk/src/functions/bundle.ts'; bundleEntry({ path: 'tools/script-bench/src/handler.ts', scriptSandbox: true }, process.argv[1])" "$PWD/bench-lambda"`
     (after `pnpm turbo run build --filter=@spur/script-bench^...`), then `(cd bench-lambda && zip -qr ../bench.zip .)`.
  2. `aws lambda create-function --function-name spur-test-script-bench --runtime nodejs24.x --architectures arm64 --memory-size 1024 --timeout 900 --handler dist/index.handler --role <a role with only AWSLambdaBasicExecutionRole> --zip-file fileb://bench.zip`
  3. `aws lambda invoke --function-name spur-test-script-bench --cli-binary-format raw-in-base64-out --payload '{}' docs/benchmarks/scripts-lambda.json`
  4. `node --input-type=module -e "import { readFileSync, writeFileSync } from 'node:fs'; import { renderReport } from './tools/script-bench/src/report.ts'; writeFileSync('docs/benchmarks/scripts-lambda.md', renderReport(JSON.parse(readFileSync('docs/benchmarks/scripts-lambda.json', 'utf8'))))"`
  5. `aws lambda delete-function --function-name spur-test-script-bench`; delete `bench-lambda/` and `bench.zip`.
  6. Under load: run the escape suite and the script-runtime timing tests three times in a row
     while a steady intake runs (`pnpm --filter @spur/script-runtime test`), as section 18's
     WP-610 row asks ("verified stable under load").
- **Who**: operator; the spec owner records D-05.
- **Expected**: the report says arm64, 1024 MB, `cappedBy: lambda`, and whether REQ-SCR-014's
  budget is met. Commit `docs/benchmarks/scripts-lambda.json` and `scripts-lambda.md`. Record the
  D-05 decision in ADR-004. If the budget is missed, the isolated-vm fallback must then be planned:
  a work package where the isolated-vm adapter passes the escape suite and the benchmark (section
  18 WP-610). The escape suite and timing tests pass on every run under load.
- **Evidence**: the committed report, the ADR-004 change, the three test summaries.

### G6-18 Restore drill (NFR-12)

- **Local equivalent** (CR-131): partly. `pg_dump` and `pg_restore` of the compose Postgres; Aurora, DynamoDB and S3 restores wait for G6-full.
- **Command**: in staging: restore the tracking table to a point in time
  (`aws dynamodb restore-table-to-point-in-time --source-table-name spur-staging-tracking --target-table-name spur-staging-tracking-drill --use-latest-restorable-time`),
  restore the Aurora cluster to a point in time into a new cluster, and restore one deleted payload
  object from its noncurrent version; check a known artifact in each; delete the drill copies.
- **Who**: operator.
- **Expected**: each restore completes and holds the data written before the restore point.
  Prod keeps 35 days of point-in-time recovery (`database.backupRetentionDays`, which the config
  requires to be 35 in `prod`, and the table's point-in-time recovery) and S3 versioning on
  payloads. Record the time each restore took.
- **Evidence**: the restore commands, times and checks; then schedule the quarterly drill.

### G6-19 Security review signed off (section 17 G6)

- **Local equivalent** (CR-131): partly. The reviewer signs the code-level rows; the account-level checks and final sign-off wait for G6-full.
- **Command**: the reviewer reads `docs/security/v1-review.md` and the G6 report, and fills its
  sign-off block.
- **Who**: security reviewer; the spec owner accepts any listed exception.
- **Expected**: every REQ-SEC row has passing evidence; the open risks are accepted or fixed; the
  account-level checks of G6-05, G6-08 and G6-14 passed.
- **Evidence**: the signed review in the G6 report pull request.

## Chaos levers on staging (WP-608b)

NFR-08 and NFR-09 under duplicate deliveries, killed workers and slow partners (section 17 "Load
and chaos", Q-705). Moved here from `docs/benchmarks/README.md`. No product code has a fault flag,
and nothing uses AWS Fault Injection Service (Q-705). Each lever needs `--env test|staging`; it
refuses without `--confirm`, and `--dry-run` prints the exact AWS calls or requests it would make
and makes none. Run the dry run first and keep its output.

Run the levers with test or staging credentials only, never production credentials. The role
needs no more than this (`packages/adapters-aws/src/chaos-levers.ts`):

- Lambda: `lambda:GetFunctionConcurrency`, `lambda:PutFunctionConcurrency` and
  `lambda:DeleteFunctionConcurrency` on `spur-<env>-poll-channel` and `spur-<env>-job-*` only.
- SQS: `sqs:StartMessageMoveTask`, `sqs:ReceiveMessage`, `sqs:DeleteMessage` and
  `sqs:GetQueueAttributes` on `spur-<env>-*-dlq`, and `sqs:SendMessage` on the source queues
  `spur-<env>-{ingest,process,flush,deliver}` (with `kms:Decrypt` and `kms:GenerateDataKey` on
  the queues' key).
- `duplicate-file` uses the load runs' channel credentials (WP-608), not AWS calls, except on `s3`,
  where it needs `s3:PutObject` on the inbox bucket.

Every lever refuses `SPUR_ENV` naming another environment or production, and any resource variable
that does not name a `spur-<env>-…` resource (WP-608's guard); `duplicate-file` on `s3` also
needs `SPUR_LOAD_S3_BUCKET` to name a `spur-<env>-…` bucket.

1. Start a steady intake (WP-608 step 2) on a tenant, so work is in flight during each lever. Use a
   few hundred files over the run (section 17, Q-861). Use a route that merges `per-run` for at
   least one run, so the `flush` stage is under the levers too, and note its files for the Q-860
   ceiling.
2. Throttle each job function in turn, mid-run:
   `pnpm load chaos throttle --env staging --function <job-process|job-flush|job-deliver|poll-channel|job-ingest> --seconds 300 --confirm`.
   It reads the function's reserved concurrency, sets 0, waits, then puts the value back (or removes
   it when none was set), also after Ctrl-C; a second Ctrl-C during the restore is ignored. If the
   restore fails it prints the exact `aws lambda put-function-concurrency` (or
   `delete-function-concurrency`) command to run by hand. It refuses a function already at 0:
   restore that one first, from `infra/cdk/src/config/staging.ts`.
3. Send the same file twice on a channel:
   `pnpm load chaos duplicate-file --env staging --channel http --url <http-in URL> --api-key <key> --confirm`
   (sftp and s3 read the `SPUR_LOAD_*` variables of the load runs).
4. Start the slow partner: `pnpm load chaos slow-partner --env staging --sim-url <partner simulator service URL> --confirm`
   (the chaos persona, whose `slow-sftp` scenario is the slow partner).
5. After the intake, if any DLQ holds messages, move them back and let them finish:
   `pnpm load chaos redrive --env staging --queue <ingest|process|flush|deliver> --region <region> --account <id> --confirm`.
6. Write the WP-608 report over the run's window and record, for the G6 report: the levers run and
   their times, the dry-run output, the report's lineage counts (every accepted file sent, none
   missing), the duplicate file's second copy refused as `DUPLICATE_FILE` (or skipped, per the
   channel's duplicate policy), the DLQ depth after the redrive (0), that each throttled
   function's reserved concurrency is back at its configured value, and the write units against
   the ceiling below (G6-12).

## Write-unit ceiling for `per-run` routes (Q-860)

REQ-TRK-002 gives write budgets for merge `none` only (28 units for a one-document file, 15 per
document in a file of 500, plus 2 per control number, Q-281). Routes that merge `per-run` also
write the merge batch, its members and the merged file. That cost belongs mostly to each merged
file, not to each document, so the ceiling has a per-file term. The spec owner asked for an absolute
ceiling for these routes (Q-860, 2026-12-26):

> For each inbound file on a `per-run` route, the run may write at most
> **42 units + 11 units per document + 2 units per control number the file carries** (`UNB`, `UNG`
> and `UNH`, as Q-281 counts them). The run's ceiling is the sum over its inbound files. A chaos
> run adds, per kill, the merge `none` budget of the largest file in flight (WP-608b's re-run
> allowance).

**Measured** on the engine's in-memory setup, not on the compose stack. The setup is
`packages/engine/test/budget` (`scheduledWorld` with the metered tracking table): one polled
EDIFACT ORDERS file per run, merge `none` against the same route with `per-run`, process, flush and
deliver all counted. The `WriteMeter` units are base-table writes, with DynamoDB's per-kilobyte and
transaction rules applied. It was a one-off probe and is not committed (2026-12-27):

| Documents in the file | Control numbers | merge `none` | `per-run` | Ceiling |
| --- | --- | --- | --- | --- |
| 1 | 2 | 32 | 52 | 57 |
| 2 | 3 | 48 | 64 | 70 |
| 3 | 4 | 64 | 76 | 83 |
| 5 | 6 | 96 | 100 | 109 |
| 20 | 21 | 336 | 280 | 304 |
| 100 | 101 | 1,622 | 1,244 | 1,344 |

`per-run` fits 38 + 10 per document + 2 per control number; the ceiling adds about 10% over that
fit. It also covers the reviewer's X12-output probe (1, 2 and 5 documents: 55, 67 and 103 units)
and WP-608b's compose-stack run: 582 units for nine files and 20 documents, against a ceiling of at
least 656 (9 × 42 + 20 × 11, plus 2 for each of at least 29 control numbers).

Examples:
- a one-document file with `UNB` and `UNH` may write 42 + 11 + 4 = 57 units;
- a file of 500 documents (one `UNB`, 500 `UNH`) may write 42 + 5,500 + 1,002 = 6,544 units.

Several files merged into one output per run (a poll that finds many files) write less than the
sum, because the per-file term is then paid once per run, so they stay within it.

Units are base-table writes only: REQ-TRK-002 leaves index writes outside the budget, and the
figures above are base-table figures. G6-12 says how to measure them on staging. The offline suite
still bounds the kill runs relative to a clean run (`apps/worker/test/chaos/killed.int.test.ts`).
Moving this ceiling into a check in code, and measuring it on the compose stack, is a follow-up of
WP-608c.
