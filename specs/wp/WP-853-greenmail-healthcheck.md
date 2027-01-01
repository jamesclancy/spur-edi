# WP-853: GreenMail starts reliably when the whole local stack starts
Phase: P8 · Packages: docker/compose.yaml (`greenmail` service only), tools/stack-health (compose rules and their unit tests) · Depends on: WP-002, WP-406b
Requirements: NFR-13; section 17 Gate G0 ("local stack boots"); section 5 "Local services" row (pinned images); WP-002 AC1

## Goal
CI's `integration (@spur/stack-health)` job fails at random with `unhealthy: greenmail` in
"AC1 G0 NFR-13 local stack healthy under 120s from no running containers", and the same symptom
fails the partner-simulator stack test (main runs 53047672192, 53122048277 and others on 2026-12-31
and 2027-01-01). The AC1 diagnostics show the cause: the greenmail container has exited with code 1,
and its log ends with `IllegalStateException: Could not start mail server imaps, try to set server
startup timeout > 2000 ... or -Dgreenmail.startup.timeout`. GreenMail waits only 2 seconds by default
for each of its servers to start; IMAPS and POP3S first build a TLS context from the dev-only
keystore, and while a dozen containers (two of them JVMs) start at once on a shared runner, that can
take longer. GreenMail then exits, the service has no restart policy, and no health check can pass.
When this is done GreenMail waits long enough for its servers to start under that load, and a compose
rule keeps the setting from being dropped.

## Inputs
docker/compose.yaml (WP-002, WP-406b); tools/stack-health compose rules and tests; the failing CI logs.

## Deliverables
1. `greenmail` in docker/compose.yaml sets `-Dgreenmail.startup.timeout` to 30 seconds in
   `GREENMAIL_OPTS`. The image stays pinned at `greenmail/standalone:2.1.18`; the health check,
   the 120 s budget and the tests' retries are unchanged.
2. A compose rule in tools/stack-health that reports a greenmail service whose startup timeout is
   missing or below 30 seconds, with unit tests.

## Acceptance criteria
- [ ] AC1 (NFR-13, G0) docker/compose.yaml's greenmail sets a server startup timeout of at least
  30,000 ms; the compose rule reports nothing for the real file.
- [ ] AC2 The rule reports a greenmail service with no startup timeout, with one under 30,000 ms, and
  with a value that is not a number.
- [ ] AC3 (WP-002 AC1) CI's `integration (@spur/stack-health)` job passes on this PR, including on
  re-runs, with the 120 s budget unchanged.

## Test plan
Unit tests in tools/stack-health/test for AC1 and AC2. AC3 is CI's existing stack test, re-run on the PR.

## Out of scope
Raising the 120 s budget, adding retries to any test, a restart policy that hides a failed start,
other services, and the partner-simulator test.

## Frozen contracts
None.

## New dependencies
None.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
