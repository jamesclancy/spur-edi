# WP-853b: Testcontainers GreenMail gets the same 30 s startup timeout as Compose
Phase: P8 · Packages: packages/channels (test/ only), tools/holdout-runner (test/ only), tools/partner-simulator (test/stack.int.test.ts and a dev dependency on @spur/stack-health) · Depends on: WP-853
Requirements: NFR-13; section 17 "Digital twins"; WP-853 AC1

## Goal
WP-853 found that GreenMail gives each mail server 2 s to start and then exits, and set
`-Dgreenmail.startup.timeout=30000` in docker/compose.yaml. Three integration tests start their own
GreenMail with Testcontainers and their own `GREENMAIL_OPTS`, without that setting, so they can hit
the same failure under load. When this is done they take the timeout from docker/compose.yaml through
one shared helper, so they cannot drift from it. The partner-simulator stack test also prints
compose's view of the unhealthy services when `stack:health` fails, as stack-health's own test does.

## Inputs
docker/compose.yaml and the compose rule from WP-853; stack-health's `stackState` diagnostics
(tools/stack-health/test/diagnostics.ts).

## Deliverables
1. packages/channels/test/greenmail-twin.ts: `GREENMAIL_STARTUP_OPT`, the
   `-Dgreenmail.startup.timeout=…` option read from greenmail's `GREENMAIL_OPTS` in
   docker/compose.yaml. It throws if the option is missing.
2. packages/channels/test/mail.int.test.ts, tools/holdout-runner/test/stack.int.test.ts and
   tools/holdout-runner/test/aws-target.int.test.ts add it to their GreenMail `GREENMAIL_OPTS`.
3. tools/partner-simulator/test/stack.int.test.ts passes `stackState` output as the assertion
   message when `stack:health` reports a failure.

## Acceptance criteria
- [ ] AC1 (WP-853 AC1) `GREENMAIL_STARTUP_OPT` is the option from docker/compose.yaml, with at least
  30,000 ms; a unit test proves it.
- [ ] AC2 The three Testcontainers GreenMail starts use `GREENMAIL_STARTUP_OPT`; their CI
  integration jobs pass.
- [ ] AC3 The partner-simulator AC7 test prints compose's service states and the unhealthy
  services' last log lines when `stack:health` fails; its CI integration job passes.

## Test plan
A unit test for AC1 in packages/channels/test. AC2 and AC3 are proven by the existing CI
integration jobs for channels, holdout-runner and partner-simulator.

## Out of scope
Source code of any package, docker/compose.yaml, other containers, and holdout scenario content.

## Frozen contracts
None.

## New dependencies
None (a workspace dev dependency only).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
