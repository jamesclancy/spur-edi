# WP-314n: Holdout format 2: worker and channel faults
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314g, WP-314k, WP-408c
Requirements: CR-037 section 11 and decision point 5 (as approved); REQ-ENG-003, REQ-ENG-006, REQ-CH-002, REQ-CH-005, REQ-CH-009, REQ-ACK-005, NFR-08; section 8 "Idempotency and leases", deliver backoff; section 17 "Digital twins" (Chaos Partner: "slow and flaky SFTP"), "Load and chaos" (killed workers, slow channels)

> **Blocked until CR-037 is approved.** Build to CR-037 as approved.

## Goal
Scenarios can stop and restart their worker, and make one channel's twin refuse connections, answer slowly, cut connections, answer an HTTP status, or send a chosen AS2 MDN, and then recover, all without touching any other scenario or the shared containers.

## Inputs
- CR-037 section 11 (`fault: worker` with `state`; `fault: channel` with `mode` `down`, `slow`, `cut`, `status`, `mdn`, `clear`), section 5 (`{twin.host}`, `{twin.port}` bindings) and decision point 5 (local only).
- WP-314k: each scenario's own worker, in a child process the runner starts.
- WP-314g bindings; WP-408c HTTP twin behaviours; WP-407 `LocalAs2Transport` MDN modes (`positive`, `negative`, `failed`, `none`).
- `tools/partner-simulator/src/fault-proxy.ts` (WP-408): an in-house TCP fault proxy (latency, bandwidth cap, dropped connections), for reuse or as the model.

## Deliverables
- `fault: worker`, `state: stopped`: kills the scenario's worker child process (WP-314k) with `SIGKILL`, so jobs in flight are neither completed nor released and their leases expire as after a crash (section 8); `state: running` starts a new worker child for the tenant on the same queues. Both are idempotent.
- A per-scenario TCP fault proxy for each channel bound to `{twin.host}` and `{twin.port}`: listening on a free loopback port, forwarding to the real twin; modes `down` (refuse), `slow` (`latencyMs`, optional `bytesPerSecond`), `cut` (close after `afterBytes`), `clear`. The FTP passive data ports are proxied too, or FTP channel faults are refused at load with a named reason if the builder finds them impossible.
- `status` on `http-out` channels through WP-408c behaviours on the channel's URL path; `mdn` on `as2` channels by setting the scenario worker's stub MDN mode.
- A channel fault on a channel not bound through the proxy, `status` on a non-`http-out` channel, or `mdn` on a non-`as2` channel is rejected at load (exit 2). Every fault ends when the scenario ends.
- On `--target aws`, a fault step fails with `step <n> (fault): not available on target aws` (decision point 5).
- Gate entries switched on (WP-314f).

## Acceptance criteria
- [ ] AC1 A scenario that stops the worker while a file is in `processing`, waits, and starts it again ends with the file delivered exactly once ("No unexpected files" holds) (REQ-ENG-003, section 17 "killed workers", integration tag).
- [ ] AC2 An `sftp` outbound channel with `mode: down` fails delivery and is retried on the backoff schedule; after `clear`, the file is delivered once (REQ-ENG-006).
- [ ] AC3 An `sftp` inbound channel with `mode: slow` still receives the file whole; with `mode: cut` mid-download the remote file is untouched and received on a later poll (REQ-CH-002, NFR-08).
- [ ] AC4 An `http-out` channel with `status: 503, times: 2` is delivered on the third attempt; with `status: 400` it ends `error` `CHANNEL_REJECTED` (REQ-CH-009).
- [ ] AC5 An `as2` channel with `mdn: negative` records one `error` event with `CHANNEL_REJECTED` on the file artifact, and the file stays `sent` (REQ-ACK-005, Q-053).
- [ ] AC6 A fault in one scenario does not change the result of a scenario running beside it.

## Test plan
- Unit tests for the proxy modes with in-process sockets, and for worker stop and start with fakes.
- Integration tests (integration tag) on the compose twins.

## Out of scope
- Clock control (WP-314o); faults in the compose services themselves; staging chaos tests (WP-608).

## Size
About 1,000 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
