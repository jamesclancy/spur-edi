# WP-314c: Holdout runner twin drivers, part 2: `s3` and the AS2 stub
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314b, WP-310b
Requirements: section 17 "Digital twins" (BigBox "through the AS2 stub"), holdout set B (G4); `specs/holdout-format.md` "Twin channels" (`s3`: the local S3 server; `as2`: the folder stub); REQ-CH-002, REQ-CH-010, REQ-ACK-005

## Goal
The holdout runner's local target drives `s3` channels on the local S3 server and `as2` channels through the WP-407 folder stub, on the WP-314b driver interface.

## Inputs
- WP-314b `TwinDriver` interface and local target.
- `s3` channel settings (`bucket`, `prefix`, `endpoint`, `forcePathStyle`, outbound key prefix); the local stack S3 environment (`SPUR_S3_ENDPOINT`, `SPUR_AWS_*`) and `createAwsS3ClientFactory` from `@spur/adapters-aws` (the only allowed home of AWS SDK imports, AGENTS.md).
- WP-407 stub layout: `<stubRoot>/inbox/<channelId>/` for inbound, `<stubRoot>/outbox/<connectorId>/<transferId>/<filename>` plus `manifest.json` for outbound (`stubInboxFolder`, `AS2_STUB_MANIFEST`); `as2` settings (`connectorId`).
- WP-310b: the worker's `SPUR_AS2_STUB_DIR`, which the runner's per-scenario worker gets from the runner's environment.

## Deliverables
- `src/local/twins/s3.ts`: `drop` puts `<prefix><name>` in the channel's bucket; `list` reads objects under the outbound prefix, without temporary keys; `clean` deletes what the scenario left; claim key `s3://<bucket>/<prefix>`. Credentials are the local stack's, from the environment (the bundle carries none).
- `src/local/twins/as2.ts`: `drop` writes aside and renames into the stub inbox of the scenario tenant's channel id (unique per tenant, so no claim is needed); `list` returns each sent file under `outbox/<connectorId>/` with its own file name, skipping `manifest.json`; claim key `as2://<connectorId>`, since the connector id comes from the bundle and is shared by scenarios that apply it; `clean` removes the scenario's transfer folders.
- The runner's environment gains `SPUR_AS2_STUB_DIR` (same default as the worker), validated at start; the per-scenario worker gets the same value.

## Acceptance criteria
- [ ] AC1 A synthetic scenario with an `s3` inbound channel (cron schedule) and an `s3` outbound channel on the local S3 server passes (integration tag).
- [ ] AC2 A synthetic scenario that drops an X12 file into an `as2` inbound channel and expects the outbound file on an `as2` channel passes, and an `expect.artifacts` entry sees the outbound file artifact `sent` (REQ-CH-010).
- [ ] AC3 The stub's `manifest.json` is never read as an outbound file, and a file sent twice through the stub fails "No unexpected files".
- [ ] AC4 Two parallel scenarios on the same connector id never overlap (claim), and the stub inbox of one tenant's channel is never read by another scenario.
- [ ] AC5 No module of the runner imports an AWS SDK package directly (AGENTS.md).

## Test plan
- Unit tests for both drivers with a temporary folder and a fake `S3ChannelClient`.
- Integration tests (integration tag) on the compose S3 server and a temporary stub root.

## Out of scope
- Faults and MDN modes (CR-037, WP-314n); the s3 inbox (event) path (Q-336 point 2).

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
