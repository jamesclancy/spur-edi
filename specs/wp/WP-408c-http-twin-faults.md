# WP-408c: HTTP twin answers, delays and recoveries per path
Phase: P4 · Packages: tools/partner-simulator (src/capture.ts, src/service.ts, their tests), docker/README.md · Depends on: WP-408b
Requirements: CR-037 section 11 (`status` faults, as approved); REQ-CH-009; section 17 "Digital twins" (Chaos Partner), "Load and chaos" (slow channels)

> **Blocked until CR-037 is approved.** Build to CR-037 as approved.

## Goal
A test tool can tell the partner simulator's capture area how to answer requests under a path: with a given status for the next n requests and then normally, after a delay, or by dropping the connection, so `http-out` retries, backoff and `CHANNEL_REJECTED` or `CHANNEL_UNREACHABLE` outcomes (REQ-CH-009) can be tested and recover.

## Inputs
- WP-408b capture area and `/_captures` control API.
- WP-405 `http-out` status mapping: success codes, `401` and `403` to `CHANNEL_AUTH`, other `4xx` to `CHANNEL_REJECTED`, `5xx` after retries and timeouts to `CHANNEL_UNREACHABLE`.

## Deliverables
- Control API `PUT /_captures/behaviour?prefix=<path prefix>` with `{ "status": <100..599>, "times": <n or null>, "delayMs": <0..300000>, "drop": <bool> }` and `DELETE /_captures/behaviour?prefix=<path prefix>`. The longest matching prefix applies. After `times` requests the behaviour ends by itself.
- Requests answered by a behaviour are still captured, marked with the status they got, so a test can tell attempts from deliveries; the read-back lists `answeredStatus`.
- No new dependency.

## Acceptance criteria
- [ ] AC1 With `status: 503, times: 2` on a prefix, the next two requests get `503`, the third `200`; all three are listed with their answered status.
- [ ] AC2 `delayMs: 2000` delays the answer by at least 2 seconds; `drop: true` closes the connection without an answer.
- [ ] AC3 Behaviours on `/capture/a/` do not affect `/capture/b/`; `DELETE` ends one at once.
- [ ] AC4 An `http-out` channel against the simulator with `status: 400` on its path fails delivery with `CHANNEL_REJECTED` (REQ-CH-009, integration with `packages/channels` in a test of this package only).

## Test plan
- Unit tests with an in-process server.

## Out of scope
- TCP faults for other twins (the runner's proxy, WP-314n).

## Size
About 350 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
