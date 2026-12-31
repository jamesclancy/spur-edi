# G7 verification runbook

> **Staging steps deferred with G6-full (Q-1094, CR-131).** Steps marked *staging* need the
> `staging` account, which waits for G6-full. G7's two staging conditions (holdout set D on
> staging, the synchronous translate p95) are deferred, not waived: until they run, the G7 report
> marks them "deferred to G6-full" and recommends at most a partial pass, and v1.2 is not released.
> Each step has a "Local equivalent" line; a local run is never staging evidence.

The steps of Gate G7 (section 17) that a person runs, for items 1, 4 (hosted), 5, 6 and 7, and the
check that an auth-stack deploy keeps tenant providers on the console client (WP-810b, Q-1067c).
Everything else in G7 is proved by tests that CI runs on every commit of `main`; the
[G7 report](../../specs/gates/G7-report.md) lists them. Builders and CI stay offline: no pull
request workflow holds AWS credentials, and none runs a step below.

Roles: the **operator** has deploy and read credentials for `staging` (and `test`); the
**integrator** runs the holdout sets outside the repository; the **security reviewer** signs
[the P8 review](../security/p8-review.md); the **spec owner** decides G7.

Rules for every step:

- Use the release candidate's commit (`<sha>`, a commit on `main`) for every step, and write it in
  the G7 report.
- Use staging or test credentials only. The load generator and the holdout runner refuse
  production names themselves.
- A step that fails stops the steps that depend on it: record the failure in the G7 report and
  open a question or backlog entry.
- Never paste payload content, tokens, secrets or scenario text into the report.

## Steps

### G7-01 CI on the release commit ran and passed the G7 suites

- **Local equivalent**: the same; it reads GitHub, not AWS.
- **Command**: `gh run list --workflow ci --commit <sha> --json databaseId,event,conclusion` (the
  `push` run on `main`), then
  `gh run view <id> --json jobs --jq '.jobs[] | [.name, .conclusion] | @tsv'`; then, on a checkout
  of `<sha>`, `pnpm repo:check`.
- **Who**: operator.
- **Expected**: the `push` run's conclusion is `success`, and every job is `success`, among them
  `verify (heavy2)` (the API unit tests: the cross-scope suite `apps/api/test/cross-scope.test.ts`
  and `cross-scope-config.test.ts`), `verify (tests)` (the GraphQL and MCP unit tests, including the
  MCP manifest contract test `apps/mcp/test/manifest.test.ts`), `verify (rest)` (license gate,
  repo checks), `integration (@spur/api)`, `integration (@spur/db)`, `integration (@spur/mcp)`,
  `mapping-graph property` and `osv-scanner`. `pnpm repo:check` prints "G7 evidence" among the
  checks passed: every test the G7 report and the P8 review cite exists and is not skipped
  (`tools/repo-checks/src/g7-evidence-check.ts`, WP-838 deliverable 4).
- **Evidence**: the run id and the job list, pasted in the report's "Automated checks" section.

### G7-02 Deploy the release candidate to staging (staging)

- **Local equivalent**: none. `pnpm --filter @spur/infra-cdk synth -c env=staging` proves only
  the template.
- **Command**: as G6-06 of [the G6 checklist](g6-verification.md) (tag `v1.2.0-rc.<n>` on `<sha>`;
  the deploy workflow deploys staging). For the hosted MCP steps set `mcp.enabled`,
  `mcp.domainName` and `auth.mcpClient` in `infra/cdk/src/config/staging.ts` first, in a reviewed
  pull request.
- **Who**: operator.
- **Expected**: every `spur-staging-*` stack, `spur-staging-mcp` included, reaches
  `UPDATE_COMPLETE` or `CREATE_COMPLETE`; `SPUR_ENV=staging node infra/cdk/bin/mcp-smoke.ts` passes.
- **Evidence**: the workflow run, the stack list with statuses, the smoke output.

### G7-03 An auth-stack deploy keeps tenant providers on the console client (staging)

- **Local equivalent**: partly. `apps/api/test/identity-providers.int.test.ts` resets the client
  list on the local stand-in and checks the reconcile restores it; Cognito waits for staging.
- **Command**: with a test tenant that has one enabled provider (a test OIDC provider) and a
  verified domain:
  1. `aws cognito-idp describe-user-pool-client --user-pool-id <pool> --client-id <console client> --query 'UserPoolClient.SupportedIdentityProviders'`
     and keep the list;
  2. change something harmless in the auth stack (a tag) and
     `pnpm exec cdk deploy spur-staging-auth -c env=staging ...`;
  3. right after the deploy completes, run the describe again (the tenant provider may be gone:
     the template wrote the list back), then wait up to 5 minutes and run it again;
  4. read the reconcile function's log for the run started by the stack's status change, and the
     alarm `spur-staging-identity-provider-reconcile` (see
     [the reconcile runbook](identity-provider-reconcile.md));
  5. sign in to the console through the tenant provider with an email of the verified domain.
- **Who**: operator.
- **Expected**: within 5 minutes of the deploy the list again holds every enabled tenant provider
  and the platform providers, and no disabled one (WP-810b AC1, Q-1067 decision 3); the reconcile
  logged success and the alarm stayed `OK`; the sign-in lands in the test tenant only.
- **Evidence**: the three describe outputs with times, the log line, the alarm state, a screenshot
  of the signed-in console.

### G7-04 Holdout set D re-run on staging (staging)

- **Local equivalent**: `spur-holdout run --set D --target local` on the local stack, labelled
  "local, not staging".
- **Command**: `spur-holdout run --scenarios <set D root> --set D --target aws --target-config staging-target.yaml --report set-d-g7.json`
  (the target config as G6-09 of [the G6 checklist](g6-verification.md)).
- **Who**: integrator.
- **Expected**: 100% of critical scenarios and at least 98% overall pass (G7 item 1).
- **Evidence**: the pass counts and failing scenario names and symptoms only (never their text).

### G7-05 Holdout set E with its MCP scenarios

- **Local equivalent**: this is the run: set E runs against the local stack (Q-1099, Q-1101,
  Q-1107 decide how its webhook, timestamp and audit steps are judged).
- **Command**: `spur-holdout check --scenarios <set E root> --set E --target local`, then
  `spur-holdout run --scenarios <set E root> --set E --target local --report set-e.json`.
- **Who**: integrator, outside the repository; builders never see the scenarios.
- **Expected**: 100% of critical scenarios and at least 95% overall pass (G7 item 1).
- **Evidence**: pass counts by critical and overall, failing scenario names and symptoms only,
  supplied by the integrator into the G7 report.

### G7-06 Hosted MCP server on staging (staging)

- **Local equivalent**: partly. `apps/mcp/test/hosted-oauth.int.test.ts` runs the hosted handler
  against a local OAuth server; the Lambda, REST API and WAF wait for staging.
- **Command**: against `https://<mcp.domainName>/mcp`, with a token of the MCP app client for a
  test user who is an Operator of tenant A and of no tenant B:
  1. `initialize` with no token, with an expired token, with a token of the console client (wrong
     audience), with a token signed by another issuer, and with an ID token;
  2. `initialize` naming tenant B;
  3. `initialize` with another protocol version;
  4. with a good session: `tools/list`, then call a read tool; with `mcpPayloadAccess` off, call
     a payload tool; turn it on as an Admin of tenant A in the console, call it again, turn it off
     and call it again at once;
  5. call a write tool from a client without elicitation;
  6. call a read tool 61 times within a minute;
  7. send a request with an `Origin` not in `mcp.allowedOrigins`;
  8. read the audit log of tenant A for the call ids used.
- **Who**: operator, with the security reviewer watching.
- **Expected**: 1 answers 401 each time; 2 starts no session (403); 3 is refused; 4 lists no
  tenant field in any tool, the payload tool is refused with the setting off, answers (at most
  256 KiB, no URL) with it on, and is refused on the very next call after it is turned off; 5 is
  refused with no mutation; 6 answers `RATE_LIMITED` with a retry time; 7 answers 403; 8 shows one
  `mcp.tool_call` entry per call id that reached the API, and one `mcp.payload_read` per payload
  answer (G7 item 4). Write tools are not expected to complete on the hosted Lambda until P8-F03
  is fixed; check that a write call from an elicitation client times out with no mutation.
- **Evidence**: each answer's status and error code (no tokens), the audit rows' ids and actions.

### G7-07 Synchronous translate p95 of a 100 KB document (staging)

- **Local equivalent**: the same method against `http://127.0.0.1:4000` on the local stack,
  labelled "local indication, not staging" (Q-1094).
- **Sample size**: 500 measured calls after 20 warm-up calls that are not counted, paced at one
  call every 1.2 seconds per key (the sync limit is 60 a minute per key,
  `SPUR_RATE_LIMIT_SYNC_PER_MINUTE`); about 10 minutes. With 500 samples the nearest-rank p95 is
  the 475th value.
- **Document**: an invented D96A ORDERS interchange of 100 KB (102,400 bytes, give or take
  2 KiB) made by `tools/load-generator`'s `loadFile` with about 2,730 lines (2,700 lines are
  101,393 bytes); the same file for every call, kept beside the results with its SHA-256. The route
  is the section 10 example route (ORDERS to the JSON output), seeded in a staging test tenant.
- **Environment**: `staging`, the release candidate of G7-02, the API function as configured
  (1,024 MiB, 29-second timeout, no provisioned concurrency, so cold starts count); the client in
  the same region (an EC2 instance or CloudShell in `us-east-1`), over the public API domain,
  through CloudFront and the WAF, with an Operator API key of the test tenant.
- **Command**: for each call,
  `curl -s -o /dev/null -w '%{http_code} %{time_total}\n' -X POST -H 'x-api-key: <key>' -H 'content-type: application/octet-stream' --data-binary @orders-100k.edi 'https://<api domain>/sync/<tenant>/translate?route=<route code>'`
  in a loop with `sleep 1.2`, appending to `p95-g7.txt`.
- **Computation**: keep only answers with status 200 (any other status is a failure of the run,
  counted and reported); sort the 500 `time_total` values ascending and take the 475th
  (nearest rank, `ceil(0.95 × n)`). Report p50, p95, p99 and the maximum, and the server-side
  p95 of `SyncDurationMs` for the same window (CloudWatch metric `Spur/SyncDurationMs`,
  `endpoint=translate`, statistic `p95`, period covering the run) for comparison. The client
  number is the one G7 item 7 judges: it includes the network, CloudFront and cold starts.
- **Who**: operator.
- **Expected**: the client p95 is under 2 seconds and every call answered 200 (G7 item 7).
- **Evidence**: `p95-g7.txt`, the document's SHA-256 and size, the computed figures, the
  CloudWatch figure, the commit.

### G7-08 Visual mapper nightly property run and accessibility audit

- **Local equivalent**: `SPUR_PROPERTY_RUNS=1000 pnpm --filter @spur/mapping-graph run test:property`
  and `pnpm test:e2e:stack` for the audit.
- **Command**: `gh run list --workflow nightly --created '>=<date of sha>' --json databaseId,headSha,conclusion`;
  pick the first run whose `headSha` is `<sha>` or a later commit with no change under
  `packages/mapping-graph`; `gh run view <id> --json jobs --jq '.jobs[] | [.name, .conclusion] | @tsv'`.
  Run the stack journeys locally: `pnpm test:e2e:stack`.
- **Who**: operator.
- **Expected**: the four `property (mapping-graph n/4)` jobs (25,000 cases each, 100,000 in all)
  are `success`; the CI job `mapping-graph property` (1,000 cases) passed in G7-01; the console
  audit (`apps/web/e2e/journeys/2-a11y-audit.spec.ts`) and the visual studio audit
  (`apps/web/e2e/mappings-visual.spec.ts`, both themes) report no serious or critical issue
  (G7 item 6).
- **Evidence**: the nightly run id and job list; the audit summary.

### G7-09 Security review sign-off and gates

- **Local equivalent**: the same.
- **Command**: read [the P8 review](../security/p8-review.md); confirm in the G7-01 job list that
  `osv-scanner` and `verify (rest)` (license gate) passed on `<sha>`; check that every medium
  finding has its P8 backlog entry and that no high or critical finding is open.
- **Who**: security reviewer, then the spec owner.
- **Expected**: the review's sign-off block is filled with a decision; no open high or critical
  finding (G7 item 5).
- **Evidence**: the signed review, in the pull request that adds the G7 results.
