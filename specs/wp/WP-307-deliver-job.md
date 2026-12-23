# WP-307: Deliver job: send, temp-name upload, backoff, receipts
Phase: P3 · Packages: packages/engine (deliver) · Depends on: WP-301, WP-401
Requirements: REQ-ENG-050..055, REQ-ENG-006, REQ-CH-001, REQ-CH-004, REQ-ACK-004, REQ-ACK-005, REQ-CH-010; section 8 stage 5 "Deliver"; section 11 outbound adapters; Q-131, Q-134, Q-053

## Goal
The deliver job sends one outbound file through its channel's outbound adapter. It loads the file artifact and its bytes, resolves the channel and its secrets, renders the deterministic filename from the channel's template (REQ-CH-001), and calls `send`, which uploads to a temporary name and renames where the protocol allows and skips when the final name already exists with the same size (REQ-ENG-006). Success moves the file to `sent`, records the send receipt as an event, and, if an acknowledgement is expected, sets `ackState = expected` and `ackDueAt` from the partner's SLA (default 24 hours, REQ-ACK-004). Failure retries on the schedule 1, 5, 15, 60 and 240 minutes, then the file goes to `error` with the channel's error code (`CHANNEL_AUTH`, `CHANNEL_UNREACHABLE`, `CHANNEL_REJECTED`).

This package is on the end-to-end path and can be built in parallel with parse, translate and envelope.

## Inputs
- Section 8 stage 5 and REQ-ENG-006; section 11 `OutboundChannelAdapter`, REQ-CH-001, REQ-CH-004, REQ-CH-010; section 12 REQ-ACK-004, REQ-ACK-005.
- `packages/channels`: `createChannelRegistry`, outbound adapters (`localdir`, `s3`, `sftp`, `ftp`, `ftps`, `http-out`, `smtp`, `as2`), `renderFilename` and `createCounterAllocator` (counters with call indexes from `FILENAME_COUNTER_CALL_INDEX_BASE`), `tempName`, `SendReceipt`, secrets through the `SecretStore`.
- WP-301 framework. `JobQueue.send` with `delaySeconds` up to 900.
- Decisions: Q-134 (AS2: copy the stored object to a key ending in the rendered name before the send), Q-131 (`smtp` subject placeholders), Q-053 (AS2 MDNs recorded as artifact events, separate from business acknowledgements, REQ-ACK-005).

## Deliverables
- `deliver` stage handler: load artifact, bytes (ranged read when the file is a range), channel from the snapshot, secrets; render the filename once and store it on the artifact so retries reuse it; call `send`; record the `SendReceipt` as an event; complete to `sent`.
- Acknowledgement expectation: when the partner's acknowledgement settings expect one for this editype, set `ackState = expected` and `ackDueAt = sent time + ackSlaMinutes` (partner, then tenant default, then 24 hours). CR-032 (2026-12-23) replaces the interim reading of Q-263; WP-317 applies it.
- Backoff: on a retryable channel error, re-send the job with the next delay of the schedule; delays over the queue's 900 s maximum are reached in steps, with the due time derived from the recorded failure events so no job message field is added. After the fifth retry, `error` with the channel's code.
- AS2 per Q-134: the object copy to a key ending in the rendered name, then the transport send.
- Metrics `FilesSent`, `Errors` by code.

## Acceptance criteria
- [ ] AC1 A file artifact at `enveloped` with a `localdir` channel is written to the folder under the rendered name, through a temporary name, and moves to `sent` with a receipt event (REQ-ENG-050..055, REQ-CH-001).
- [ ] AC2 A re-delivered deliver job for a file already at the final name with the same size skips the upload and completes once (REQ-ENG-006, NFR-09).
- [ ] AC3 With a channel failing `CHANNEL_UNREACHABLE`, retries happen at 1, 5, 15, 60 and 240 minutes (fake clock and memory queue delays), then the file is `error` with `CHANNEL_UNREACHABLE` (section 18 minimum "backoff schedule").
- [ ] AC4 `CHANNEL_AUTH` and `CHANNEL_REJECTED` follow the catalogue's retryable flags (REQ-ENG-007).
- [ ] AC5 A partner that expects a 997 gets `ackState = expected` and `ackDueAt` equal to sent time plus its SLA; a partner without an SLA uses the tenant default, then 24 hours (section 18 minimum "ack expectation set", REQ-ACK-004).
- [ ] AC6 A filename template with `{counter:key}` uses the same counter value on every retry of the same file (REQ-CH-001).
- [ ] AC7 An AS2 send copies the object to a key ending in the rendered filename before the transport call (Q-134).
- [ ] AC8 Secrets are read from the SecretStore and never appear in events, logs or the artifact (REQ-CH-004).

## Test plan
- Unit tests in `packages/engine/test/deliver/` with the memory adapter set, the `localdir` adapter on a temp folder, a fake failing adapter, and the AS2 local stub.

## Out of scope
- Filename hook scripts (REQ-CH-001 "or a hook script", REQ-SCR-012): CR-030 (`defineHook`, Q-232, Q-255) is proposed. A hook work package follows once it is approved, after the end-to-end path works.
- Resend runs (WP-309). Acknowledgement matching (WP-308b).

## Size
About 1,100 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
