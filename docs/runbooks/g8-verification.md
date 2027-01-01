# G8 verification runbook

The steps of Gate G8 (section 17) that a person runs: the clean-checkout guide build (item 1), the
stack journeys and integration suites that CI runs only when the stack changes (items 3, 4, 5, 7
and 9), the timed getting-started tutorial by a person new to Spur (item 6), the nightly property
run (item 9) and the reading of the accuracy review (item 8). Everything else in G8 is proved by
tests that CI runs on every commit of `main`; the [G8 report](../../specs/gates/G8-report.md) lists
them. Every step runs on a local machine or reads GitHub; none needs AWS credentials.

Roles: the **operator** runs the commands and fills in the report; the **new user** is a person who
has not used Spur, its console or this repository before, and who has not read the spec; the
**spec owner** reads the accuracy review and decides G8.

Rules for every step:

- Use one commit of `main` (`<sha>`) for every step, and write it in the G8 report.
- A step that fails stops the steps that depend on it: record the failure in the G8 report and
  open a question or a P9 backlog follow-up.
- Never paste payload content, tokens or secrets into the report. The tutorial's values are
  invented and may be quoted.
- Nothing here publishes or tags anything. G8 releases nothing: no page calls the product released
  or production-ready.

## Steps

### G8-01 CI on the gate commit ran and passed the G8 suites

- **Command**: `gh run list --workflow ci --commit <sha> --json databaseId,event,conclusion` (the
  `push` run on `main`), then
  `gh run view <id> --json jobs --jq '.jobs[] | [.name, .conclusion] | @tsv'`.
- **Who**: operator.
- **Expected**: the `push` run's conclusion is `success`, and every job is `success`, among them
  the `verify` shards (the docs site tests: link check, reference staleness, help link map,
  cookbook, envelope, webhook verifier, CLI usage, bundle file list, onboarding, role rules, MCP
  manifest, the clean-room scan and the G8 report check `tools/docs-site/test/g8-report.test.ts`;
  the web unit tests; the starter kit build and mapping tests; the license gate),
  `mapping-graph property` (1,000 cases) and `osv-scanner`.
- **Evidence**: the run id and the job list, pasted in the report's "Automated checks" section.

### G8-02 Build the guide from a clean checkout

- **Command**: in an empty folder, `git clone <repository> spur && cd spur && git checkout <sha>`,
  then `pnpm install --frozen-lockfile`, `pnpm docs:build` and `pnpm license:check`.
- **Who**: operator.
- **Expected**: `pnpm docs:build` exits 0 and prints no problem, so no broken link, anchor or
  navigation entry; `tools/docs-site/dist/index.html` exists; `pnpm license:check` exits 0, so the docs
  site's one dependency `marked` and the console's `fflate` pass the license gate. The osv gate
  result is the `osv-scanner` job of G8-01.
- **Evidence**: the last lines of each command's output.

### G8-03 Run the stack journeys

- **Command**: on a checkout of `<sha>` with Podman or Docker and about 12 GB of free memory,
  `pnpm test:e2e:stack`. It starts its own isolated stack and stops it afterwards. Then
  `pnpm test:e2e` for the console journeys that need no stack, among them `e2e/docs.spec.ts`.
- **Who**: operator.
- **Expected**: every journey passes, among them `12-getting-started.spec.ts` (the tutorial, step
  by step, under 15 minutes), `13-edifact-import.spec.ts` (the console EDIFACT directory import of
  an invented directory) and `10-visual-mapper.spec.ts` (reorder, drop on a mapped field, palette
  and node moves, each by drag and by keyboard); in `pnpm test:e2e`, the guide under `/docs` loads
  signed out with no script, and axe finds no serious issue in either theme.
- **Evidence**: the Playwright summary line of each run (passed, failed, flaky counts), and each
  failing or flaky test name.

### G8-04 Run the starter kit and walkthrough integration tests

- **Command**: on a checkout of `<sha>` with Podman or Docker,
  `pnpm --filter @spur/starter-kit test:int`, then `pnpm --filter @spur/docs-site test:int`, then
  `pnpm --filter @spur/api test:int grammars-code-lists`.
- **Who**: operator.
- **Expected**: all pass: the kit imports into an empty tenant with only creates and beside the
  development seed with no deletes, and each sample file gives its expected output; the UN/EDIFACT
  walkthrough runs from the invented directory to the delivered JSON order; a console directory
  import stays in its tenant.
- **Evidence**: the test summary lines.

### G8-05 Prepare a clean local stack for the timed tutorial

- **Command**: on the machine the new user will use, with nothing else of Spur running:
  1. `git clone <repository> spur && cd spur && git checkout <sha>`, then
     `pnpm install --frozen-lockfile`. A checkout that ran Spur before may be used instead after
     `pnpm stack:reset` and `rm -rf .data`, which remove the database, the stored files and the
     demo folder.
  2. `pnpm dev`, and wait for its "Drop … into …" line.
  3. In a second terminal, `pnpm stack:health`, and
     `mkdir -p .data/demo/tutorial/in .data/demo/tutorial/out` as the tutorial says.
- **Who**: operator, before the new user sits down.
- **Expected**: `pnpm stack:health` reports every service healthy; `http://localhost:3000` shows the
  console's sign-in; the tenant `acme` holds only the development seed (no partner `LANTERN`
  and no channel, grammar, mapping, rule or route the tutorial creates).
- **Evidence**: the `pnpm stack:health` output and the time it finished.

### G8-06 Time the getting-started tutorial with a person new to Spur

- **Command**: the new user opens the published guide page
  [A first route in 15 minutes](../guide/getting-started.md) (or `/docs/getting-started.html` in the
  console) and follows it from "Step 1: sign in" to "Step 12: the delivered file", with no help
  from the operator. The operator watches and keeps time with a stopwatch, and answers no question
  about the product; a question the page does not answer is recorded.
- **Who**: new user (follows the page); operator (times and records).
- **Stack state**: as G8-05 leaves it: a clean local stack from `pnpm dev` on `<sha>`, where
  `pnpm stack:health` has reported every service healthy, the two tutorial folders exist and the
  console is not yet signed in. The stack keeps running for the whole attempt; restarting it
  restarts the attempt.
- **Start**: when the new user opens `http://localhost:3000` in the browser, after
  `pnpm stack:health` reported healthy. (Decided in Q-1229: `pnpm dev` starts the Compose services
  `pnpm stack:up` starts, and the API, worker and console the tutorial needs.) Reading the guide before that moment is not timed; the
  page's "Before you start" and "Start the stack" sections are done by G8-05.
- **Stop**: when `PO-7001.json` is in `.data/demo/tutorial/out` (Step 12) and its content is the
  test case's expected output. The operator checks with
  `ls .data/demo/tutorial/out` and compares the file with the page's `expected.json`.
- **Record**: the commit `<sha>`; the machine (operating system, memory, Podman or Docker); the
  start and stop times and the elapsed minutes; the time at which each step's heading was reached;
  every place the new user stopped, went back or asked a question, with the step and what the page
  did not say; every error shown, with its code; whether the delivered file matched. Record no
  name of the new user, only "new user".
- **Expected**: the delivered file matches, and the elapsed time is at most 15 minutes.
- **Evidence**: the record above, pasted in the report under item 6.

### G8-07 The nightly property run for the visual mapper

- **Command**: `gh run list --workflow nightly --branch main --json databaseId,conclusion,headSha,createdAt`,
  then `gh run view <id> --json jobs --jq '.jobs[] | [.name, .conclusion] | @tsv'` for the first
  run on or after `<sha>`.
- **Who**: operator.
- **Expected**: the four `property (mapping-graph n/4)` jobs (25,000 cases each, 100,000 in all)
  are `success`; this covers the drag properties of the reorder, the drop on a mapped field, the
  function palette and the layout block.
- **Evidence**: the run id, its commit and the four job results.

### G8-08 Read the accuracy review

- **Command**: read the "Accuracy review" table of the G8 report and, for a sample of at least
  five pages, open the cited test or code next to the page.
- **Who**: spec owner.
- **Expected**: every guide page has a row; every contradiction found is fixed or recorded in the
  P9 backlog; the sampled claims match the cited test or code; `pnpm docs:build` output (G8-02)
  lists no page that calls the product released or production-ready, and the clean-room scan
  passed in G8-01.
- **Evidence**: the pages sampled and any disagreement, in the report under item 8.
