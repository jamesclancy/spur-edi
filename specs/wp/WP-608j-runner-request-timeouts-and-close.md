# WP-608j: Holdout runner: request timeouts, reads that end on close, and the aws-target test flakes
Phase: P6 · Packages: tools/holdout-runner (`src/local/api.ts`, `src/local/target.ts` session and target close paths, `src/aws/target.ts` and `src/aws/` readers and closer, `src/local/twins/` drivers and the `TwinDriver` contract, `src/runner.ts` and `src/steps.ts` waits, README, tests including `test/aws-target.int.test.ts`) · Depends on: WP-608i, WP-608h, WP-608g, WP-608f
Requirements: section 17 "Holdout scenarios" (set D on AWS staging; failures by scenario name and symptom only) and "Phase gates" (G6); REQ-SEC-001, REQ-SEC-005; `specs/holdout-format.md` "Running" (clean-up on `aws`), "Report"; CR-065 section 4; Q-883, Q-907

> Planned on 2026-12-27 at the spec owner's request, after the review of #384 (WP-608i), and to
> land before G6. That review found that the runner's API client sets no request timeout, that a
> session read in flight when its session closes can stay pending for ever, and that the `sftp`
> twin's `close()` ends its clients under an operation in flight. On staging one unanswered request
> could hang a whole set D run, and outside Ctrl-C (where the CLI calls `process.exit(130)`)
> nothing would end it. The same cause makes the WP-608f AC6 Ctrl-C integration test fail about 1
> run in 6 under load (it now fails at its 45 s bound instead of hanging), and the other
> `aws-target.int.test.ts` tests time out under load too.

## Goal
Every call the holdout runner makes, to the API or to a twin, ends: it answers, fails with a
named reason after a bounded time, or fails at once when its session or target closes. A
scenario's own waits are bounded by its budget and end when its session closes. After
`target.close()` the in-process run always settles, within seconds, whatever the scenario was
doing. The full `aws-target.int.test.ts` passes repeatedly under the normal local load and on CI,
because the causes of its timing failures are found and fixed, not because a check was loosened.
Nothing deploys; everything is proven offline against the local API stand-in, as WP-608f to
WP-608i did.

## Inputs
- PR #384's review comments (rounds 1 and 2) and its PR body "AC8" and "Follow-ups" sections:
  the probe timings (`ready` and `exited` done in about 13 s, then the final `await running`
  never settling), the `artifacts` read seen in flight at the interrupt, and the finding that a
  20 s abort on every HTTP request of the test did not stop a later hang (so a non-HTTP call,
  most likely a twin call, is also involved).
- `src/local/api.ts`: `createApiClient` and `graphqlAnswer` (no timeout, no signal; the body read
  is outside any bound).
- `src/local/target.ts`: `createSessionTarget`'s `close()` (aborts `interrupt`, then waits for
  `opening`, `settingUp`, the sessions and the stacks), `openSession` (`applyBundle`,
  `waitForRun`, `locations.claim`, `readArtifacts` with its retries), and `Session.close()`
  (faults, `closeDown`, `closeDrivers`, proxies, `release`, `closeStack`).
- `src/aws/target.ts` (`client(key)`, `tenantCloser`, the served worker's `artifacts`, `runs`,
  `channelHealth`), `src/aws/artifacts.ts`, `src/aws/reads.ts`, `src/aws/cleanup.ts`,
  `src/aws/as2.ts` (`agreementLock` already gives up on the `interrupt` signal, review of #383).
- `src/local/twins/driver.ts` (`TwinDriver.close()`: "closes whatever connections the driver
  holds"; `TwinDriverContext.signal`), `src/local/twins/sftp.ts` (`step`, `close()` calling
  `end()` on each client; `ssh2-sftp-client` ignores the end and close events after `end()`), and
  the other drivers' `close()` (ftp, mailbox, smtp, s3, http-in, http-out, localdir, as2).
- `src/runner.ts` (`sleepUnless`, the poll loop, the settle pause, the `finally` that closes the
  session) and `src/steps.ts` (wait steps, step delays).
- `test/aws-target.int.test.ts`, `test/bounded-wait.ts` (`waitUntil`, `within`), and
  `vitest.int.config.ts` (180 s test timeout).

## Deliverables
1. **API client timeout and abort** (`src/local/api.ts`). `createApiClient` and `graphqlAnswer`
   take an optional `{ timeoutMs, signal }`. Each request, including reading its body, is bounded
   by `timeoutMs` (default 30 000 ms; a target option, not a manifest field) and aborted by
   `signal` (both passed to `fetch` through one combined `AbortSignal`, and the body read raced
   against it). A request that times out fails with a `SetupError` reading
   `<operation> failed (TIMEOUT after <n> s)`; one aborted by its signal fails with
   `<operation> failed (SESSION_CLOSED)`. The message names the operation only: never the URL,
   key, variables or body (REQ-SEC-001, section 17 reporting rule). Other failures keep today's
   messages. The bundle upload and the import wait of `applyBundle` use the same bound and signal.
2. **Session reads end on close** (`src/local/target.ts`, `src/aws/target.ts`). Each session owns
   an `AbortController` aborted first thing in `Session.close()` and when the target closes
   (combined with `interrupt`). Every read a scenario makes through the session (`artifacts`,
   `runs`, `channelHealth`, `archives` and their `read`, `outbound`, `remote`, `graphql`, `drop`,
   `dropAnswered`, `fault`, `advanceClock`, `housekeeping`) is raced against it, so one pending at
   close rejects promptly with `<what> failed (SESSION_CLOSED)`, naming the read only. The
   `readArtifacts` retry pause and the `aws` readers' page loops stop on it too. The clean-up the
   close itself performs (WP-608f: channels inactive, twins emptied, agreements deleted, keys
   revoked) does **not** use the aborted signal: it keeps its own client, bounded by the timeout
   of deliverable 1 only, so an interrupt still closes the tenant down (REQ-SEC-005, Q-883).
3. **Twin driver calls settle on close** (`src/local/twins/driver.ts`, `sftp.ts`, and any other
   driver the audit finds). The `TwinDriver.close()` contract becomes: when it returns, every call
   of the driver that was pending has settled (rejected with a `SetupError` naming the channel and
   step, as `twinError` does), later calls are refused the same way, and `close()` itself returns
   within a bounded time (at most 10 s) even when the server never answers. For `sftp`: track the
   steps in flight, reject them on close, end each client with a bounded wait and then destroy its
   connection, so a listing in flight cannot stay pending after `end()`. Each driver call also has
   an operation bound (a driver factory option, default 60 s; not a channel setting) after which it
   fails with `channel <code>: the <type> twin did not answer <step> within <n> s`. Audit every
   other driver (ftp, mailbox, smtp, s3, http-in, http-out, localdir, `aws` as2) for a call that
   can outlive `close()` or run unbounded, and fix those found the same way; list each driver and
   the result of its audit in the PR.
4. **The run settles after `target.close()`** (`src/runner.ts`, `src/steps.ts`,
   `src/local/target.ts`). The session exposes its close signal to the runner; the poll pause,
   the settle pause, step delays and wait steps use `sleepUnless` with it, so a closed session
   ends the scenario at its next check instead of at the end of its budget. `run` settles within
   10 s after `target.close()` resolves. Any other wait a setup can be in when the target closes
   (the twin location claim `locations.claim`, `waitForRun` during `applyBundle`) gives up on the
   `interrupt` signal as `agreementLock` does, so `close()`'s wait for `settingUp` can never wait
   on a session it has not closed yet (the deadlock pattern of the #383 review). A scenario ended
   this way reports the interrupt as today; the CLI still exits 130.
5. **A scenario's own waits stay bounded.** Every loop that waits for something (`waitForRun`,
   the poll loop, wait steps, the settle period, the claim and lock waits) has a deadline derived
   from the scenario's budget or a fixed bound, and every single call inside it is bounded by
   deliverable 1 or 3. In the poll loop, a read that would end after the scenario's deadline is
   not waited for beyond deadline plus one request timeout. No unbounded `await` remains on a
   network or twin call in `src/`; the PR lists any `await` it judged safe and why.
6. **The aws-target integration flakes** (`test/aws-target.int.test.ts`, and `src/` where the
   cause lies). Find why these tests time out under load: WP-608d AC1 AC2, WP-608f AC1 AC6, the
   WP-608f AC6 Ctrl-C test, WP-608g AC3 and WP-608g AC4 to AC8 (symptoms seen: an inbound artifact
   or outbound file not seen within the budget, a run not done, the run not settling after the
   interrupt). Candidates to check, not conclusions: work left behind by earlier tests in the file
   on the shared stand-in runtime (for example tenants or schedules that keep polling the shared
   SFTP twin every second after their scenario ended), the in-process runtime's 5 ms queue poll
   under load, the shared SFTP container's connection limits, and the hangs of deliverables 1 to
   4. Fix each cause found, in the test's setup or in `src/`. Rules: **no assertion is removed or
   weakened, no retry is added (of a test, a scenario or a check), no test is skipped**, and the
   bounded waits of WP-608i deliverable 7 (60 s, 30 s, 45 s) are not raised. A fixture scenario's
   time budget may change only when the PR shows the cause and the measured time that justifies
   it; the expected outcome of every scenario stays the same. A cause that cannot be fixed within
   this package's scope is reported to the spec owner, not worked around.
7. **README** ("The aws target"): one short paragraph on the request and twin operation bounds,
   their defaults, and the two reason codes, with no secret in any example.

## Acceptance criteria
- [ ] AC1 Unit (`createApiClient` and `graphqlAnswer`, fake `fetch`): a request whose answer never
  comes fails after `timeoutMs` with `<operation> failed (TIMEOUT after <n> s)`; one whose headers
  come but whose body never ends fails the same way; one whose `signal` aborts while pending fails
  at once with `<operation> failed (SESSION_CLOSED)`; neither message holds the URL, the key, a
  variable or the body (REQ-SEC-001). Fake timers or a short bound; no real 30 s wait.
- [ ] AC2 Unit (session close): with a fake API that holds an `artifacts` request open and an
  `sftp` driver stand-in that holds a `list` open, calling `session.close()` makes both pending
  reads reject with `SESSION_CLOSED` (or the driver's closed message) within 1 s, deterministically
  (no sleeps used to order events); the close-down calls (channel deactivation, key revocation)
  are still made and succeed; `close()` resolves.
- [ ] AC3 Unit (sftp driver): with a client stand-in whose `list` never settles and whose `end()`
  never settles, `close()` returns within its bound, the pending `list` rejects with a `SetupError`
  naming the channel, and a later call is refused. The same holds for each other driver the audit
  of deliverable 3 changed. A driver call past its operation bound fails naming the channel, type
  and step.
- [ ] AC4 Unit (runner): a scenario in its settle period, in a step delay, and in a wait step,
  each with most of a long budget left, ends within 10 s of `target.close()` resolving, and `run`
  settles; a setup waiting on a twin location claim held by an open session gives up when the
  target closes, and `close()` resolves (no deadlock).
- [ ] AC5 Unit: a scenario whose every read takes longer than the request bound fails with the
  `TIMEOUT` symptom and ends no later than its deadline plus one request bound (fake clock).
- [ ] AC6 Integration: the WP-608f AC6 Ctrl-C test passes with every assertion and bounded wait
  unchanged; the final `within('the run after the interrupt', ...)` is met well inside its 45 s.
- [ ] AC7 Integration: the full `test/aws-target.int.test.ts` file passes **5 runs in a row** on
  one PR head, locally, under the normal load (another test-running agent active, as the factory
  runs at most 2 at once); the PR lists each run's duration and the load average. CI's
  holdout-runner integration job passes on the PR head.
- [ ] AC8 For each test of deliverable 6, the PR states the cause found and the fix, with the
  evidence (probe timings, logs); the diff shows no removed or weakened assertion, no retry, no
  skip, and no raised WP-608i deadline.
- [ ] AC9 No CI job runs the `aws` target against AWS (Q-690); the local target's tests and the
  WP-608d to WP-608i tests pass unchanged except where deliverable 6 fixed a test's own setup.

## Test plan
- Unit: `api.ts` timeout, body timeout and abort; session close with pending reads (AC2); the
  sftp driver's close and operation bound with stand-in clients, and each audited driver changed;
  runner and steps waits ending on close; claim wait giving up on interrupt; the poll loop's
  bound with a fake clock.
- Integration: the full `aws-target.int.test.ts` file, 5 times in a row locally (AC7), and the
  Ctrl-C test inside it (AC6). Probes added while investigating are removed before the PR.

## Out of scope
- Any product change (apps/, packages/): a cause found in product code is reported to the spec
  owner as a follow-up, not fixed here.
- Retrying a request, a read or a scenario; weakening, skipping or retrying a test.
- A manifest or target config field for the bounds; changes to `specs/holdout-format.md`.
- A per-scenario `as2` partner folder (Q-907, P7 backlog).
- Running anything against AWS; reading holdout scenarios.

## Size
About 600 to 800 changed lines with tests (about half of them tests). No new runtime dependency.
No regenerated manifest: no new runner document.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
