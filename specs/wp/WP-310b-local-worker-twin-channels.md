# WP-310b: Every twinned channel type in the local worker
Phase: P4 · Packages: apps/worker (src/local/channels.ts, src/local/sources.ts, src/local/env.ts, src/local/start.ts, src/local/dev-env.ts and their tests), docker/README.md · Depends on: WP-310, WP-309e, WP-403, WP-404, WP-405, WP-406, WP-407
Requirements: REQ-ARC-005, REQ-CH-002, REQ-CH-007, REQ-CH-009, REQ-CH-010, REQ-ACK-005; section 4 "Local topology"; section 8 run modes (scheduled, event); section 11 channel table ("Every channel type has a local digital twin so the full flow runs offline"); section 17 "Digital twins", holdout set B (G4); Q-287 point 2, Q-302

## Goal
The local worker (`pnpm dev`, `spur run` and the holdout runner's per-scenario worker) can receive from and deliver to every channel type that has a local twin, not only `localdir` and `s3`. Today `buildLocalChannelRegistry` registers `localdir` and `s3` only, so a route whose outbound leg is `sftp`, `ftp`, `ftps`, `http-out`, `smtp` or `as2` fails at delivery, a scheduled poll of an `sftp`, `ftp`, `ftps`, `imap` or `pop3` channel fails, and nothing watches the AS2 stub inbox. This is the product half of letting holdout set B run (spec owner decision of 2026-12-24); the runner half is WP-314b to WP-314e.

## Inputs
- `apps/worker/src/local/channels.ts` (`buildLocalChannelRegistry`), `sources.ts` (`startEventSources`), `env.ts`, `start.ts`, `dev-env.ts`.
- `apps/api/src/channel-registry.ts`: how the API registers every type (the registration calls and options to mirror).
- `packages/channels`: `registerSftpChannel`, `registerFtpChannels`, `registerHttpChannels`, `registerMailChannels`, `registerAs2Channel`, `LocalAs2Transport`, `createLocalAs2Inbox`, `watchAs2StubInbox`, `stubInboxFolder`.
- WP-407 local stub layout (`<stubRoot>/inbox/<channelId>/`, `<stubRoot>/outbox/<connectorId>/`) and `docker/README.md` "AS2 stub" (`SPUR_AS2_STUB_DIR`, default `docker/as2-stub/`, bind-mounted into the partner simulator).
- WP-309e: the run functions take the same registry, so `runRoute` refuses exactly what this worker cannot poll (Q-302).

## Deliverables
- `buildLocalChannelRegistry` registers, in both runtimes where they work offline: `localdir`, `sftp`, `ftp`, `ftps`, `http-in` and `http-out`, `smtp`, `imap`, `pop3`, and `as2` with a `LocalAs2Transport` on the stub root; `s3` under `local` as today. `http-in` is registered for its settings only (the API serves it). `ses-in` stays out (no twin in `specs/holdout-format.md`; Q-339).
- `SPUR_AS2_STUB_DIR` in the worker environment schema (absolute or relative to the working directory; default `docker/as2-stub` as the README says), set by `dev-env.ts`. Without a writable stub root the worker starts, logs `worker.as2_stub_unavailable` once, and an `as2` send fails with `CONFIG_INVALID`.
- `http-out` with `storeResponse` gets the engine's receive sink, as the stage handlers already have it.
- `startEventSources` starts a stub-inbox watch (`watchAs2StubInbox`) for each inbound `as2` channel of the worker's tenants, with the same stable and rescan settings as folder watches, and lists it in `channels`.
- MDN events from the local stub reach `handleAs2Event` with the worker's tracking store, so a positive or negative synthetic MDN is recorded on the file artifact (REQ-ACK-005).
- `docker/README.md`: which types the local worker serves, and the stub root variable.

## Acceptance criteria
- [ ] AC1 The registry built for `local` holds an inbound adapter for `localdir`, `s3`, `sftp`, `ftp`, `ftps`, `imap`, `pop3`, `as2` and `http-in`, and an outbound adapter for `localdir`, `s3`, `sftp`, `ftp`, `ftps`, `http-out`, `smtp` and `as2`; `memory` holds the same without `s3` (section 11 local twins).
- [ ] AC2 With the memory adapter set and a temporary stub root, a file delivered on an `as2` outbound leg is written by the stub under `outbox/<connectorId>/`, and the synthetic positive MDN appends one `AS2_MDN` event on the file artifact (REQ-CH-010, REQ-ACK-005).
- [ ] AC3 A file written into `<stubRoot>/inbox/<channelId>/` of a tenant's inbound `as2` channel is received once by the running worker and starts a run with trigger `event` (section 8 "Event").
- [ ] AC4 A route whose inbound channel is `sftp` against the compose SFTP twin, with a cron schedule, receives a file placed in its inbound path on the next tick, and delivers it on an `sftp` outbound leg to the twin's outbound path (REQ-CH-002, integration tag).
- [ ] AC5 `runRoute` on a route with an `imap` inbound channel is accepted (the worker can poll it) and one with an `http-in` inbound channel only is refused as before (Q-302).
- [ ] AC6 A missing or read-only stub root does not stop the worker; the warning is logged once and holds no path content beyond the variable name.

## Test plan
- Unit tests in `apps/worker/test/` for the registry contents per runtime and the stub-inbox source with a temporary folder and the memory adapter set.
- One integration test (integration tag) against the compose SFTP twin for AC4.

## Out of scope
- `ses-in` and `sftp-server` twins (Q-339).
- Mail twins over TLS (WP-406b); the `http-in` sink on the local API (WP-405c).
- The holdout runner (WP-314b to WP-314e).

## Size
About 450 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
