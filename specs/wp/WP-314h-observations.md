# WP-314h: Holdout format 2: events, archives, remote files, runs and channel health
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314f, WP-314e
Requirements: CR-037 section 13 (as approved); REQ-CH-002, REQ-CH-005, REQ-CH-011, REQ-CH-012, REQ-ACK-004, REQ-ACK-005, REQ-API-011; section 17 "Holdout scenarios" (expected results)

> **Blocked until CR-037 is approved.** Build to CR-037 as approved.

## Goal
Scenarios can assert what format 1 cannot see: artifact events (warnings, send receipts, AS2 MDNs), archive copies, what happened to a remote file after pickup, runs and their status, channel health after refused logins, and acknowledgement state `none`.

## Inputs
- CR-037 section 13 (`expect.acks[].ackState: none`, `expect.events`, `expect.archives`, `expect.remote`, `expect.runs`, `expect.channels`) and section 3 (`wait.until` accepts each of them).
- Ports the runner's worker already holds: `TrackingStore.listEvents`, the run reads of `TrackingStore` (runs by tenant and filter, CR-033), the state methods behind `ChannelStateStore` (`packages/channels/src/state.ts`: consecutive failures, last success); the local S3 server for the archive prefix (section 7 `t/<tenantId>/archive/<channelId>/<yyyy>/<mm>/<filename>`, and the `<filename>.<artifactId>` form, WP-405b).
- WP-314b to WP-314e drivers, extended with a `listFolder(channel, secrets, folder?)` read for remote checks.
- Codes: `SENT` (send receipt event, `packages/engine/src/deliver/stage.ts`), `AS2_MDN` (WP-407).

## Deliverables
- `ArtifactView` gains the artifact's events (level, code, data keys and values for matching only); `expect.events` checks `level`, `code`, `count` and `data` globs.
- `expect.archives`: lists the tenant's archive prefix for the channel, matches names by glob (both archive key forms), counts, and compares with an expected file when given.
- `expect.remote`: reads the inbound channel's own folder, or a bound or prepared `folder`, through its driver, and checks `present` or `absent` by name glob.
- `expect.runs`: reads the tenant's runs; `match` on `trigger` and `route` code (the `Run` record has no channel); checks `status` and `count`.
- `expect.channels`: reads channel health through the `ChannelStateStore` reading of the worker's adapters (consecutive failures, last success, latest error code).
- `ackState: none` accepted in `expect.acks`.
- Each feature's gate entry (WP-314f) is switched on. Symptoms name match fields and codes; event data values, archive keys and remote paths are never printed.

## Acceptance criteria
- [ ] AC1 A synthetic scenario whose outbound file is sent checks one `SENT` event on it, and one with `data.remoteName` matching a glob; a scenario through the AS2 stub checks one `AS2_MDN` `info` event (REQ-ACK-005).
- [ ] AC2 A channel with `archive` on makes `expect.archives` pass for the received file, and fail with `count` 2 (REQ-CH-012).
- [ ] AC3 With post-action `delete`, `expect.remote` `absent` holds after pickup; with `move` to a prepared folder, `present` holds there; with `leave`, `present` holds in the inbound folder (REQ-CH-002).
- [ ] AC4 An `sftp` inbound channel with a wrong secret in the manifest shows `expect.channels` `failures: { "min": 1 }` with `errorCode: CHANNEL_AUTH`, and `expect.runs` sees the scheduled run end `error` (REQ-CH-005, REQ-CH-011).
- [ ] AC5 A file sent to a partner that does not acknowledge our files has `ackState` `none`, and an `expect.acks` entry with `none` passes (REQ-ACK-004).
- [ ] AC6 No report line holds an event message, event data value, archive key or remote path.

## Test plan
- Unit tests for each expectation with a fake target.
- Integration tests (integration tag) with synthetic scenarios on `localdir`, `sftp` and the AS2 stub.

## Out of scope
- HTTP status, header and idempotency checks (WP-314i).
- New product events or metrics: only what the product already records is read.

## Size
About 900 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
