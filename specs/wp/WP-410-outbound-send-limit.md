# WP-410: Outbound sends stop at the deliver time limit
Phase: P4 · Packages: packages/channels · Depends on: WP-307, WP-409
Requirements: REQ-ENG-003, REQ-ENG-006, REQ-CH-001; section 8 stage 5

## Goal
Every outbound adapter stops when `ctx.signal` aborts. The deliver stage aborts it 30 seconds before its 300-second lease ends. Today only `http-out` reads the signal, so a slow SFTP or FTP upload can outlast the lease, and a second run can then write the same temporary file at the same time.

## Inputs
- WP-307 `SEND_TIMEOUT_MS` in `packages/engine/src/deliver/stage.ts`, and the finding in the review of #173.
- The outbound adapters in `packages/channels/src`: `sftp`, `ftp`, `ftps`, `s3`, `localdir`, `smtp`, `as2`.

## Deliverables
- When the signal aborts, each adapter stops the transfer, closes its connection, removes its temporary file on a best effort, and rejects with a timeout that `toChannelError` maps to `CHANNEL_UNREACHABLE`, so the backoff schedule applies.
- An adapter does not rename to the final name after the signal has aborted.
- The shared adapter contract tests cover the signal, so a new outbound adapter cannot leave it out.

## Acceptance criteria
- [ ] AC1 For each outbound adapter, a send whose signal aborts part way rejects with `CHANNEL_UNREACHABLE` within a second, and nothing is written afterwards (REQ-ENG-003).
- [ ] AC2 After an aborted `sftp`, `ftp`, `ftps`, `s3` or `localdir` send, the final name does not exist, and the next send of the same file succeeds (REQ-ENG-006).
- [ ] AC3 A signal that is already aborted opens no connection.
- [ ] AC4 An abort after the rename does not turn a finished send into a failure.

## Test plan
- Unit tests with a stalled source or stub client; the existing SFTP and FTP servers of the integration tests for AC2.

## Out of scope
- Renewing the lease during a long send. It would need a change request to the frozen `TrackingStore`. Until then a file that cannot be sent in 270 seconds is retried and ends in `error`: at the 50 MB file limit (NFR-06), that is a link slower than about 1.5 Mbit/s.

## Size
About 400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
