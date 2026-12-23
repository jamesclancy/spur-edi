# WP-411: AWS clients honour the stop signal of an outbound send
Phase: P4 · Packages: packages/adapters-aws · Depends on: WP-410
Requirements: REQ-ENG-003, REQ-ENG-006, REQ-CH-001; section 8 stage 5

## Goal
WP-410 passes the deliver stage's stop signal to `S3ChannelClient.put` and `As2Transport.startSend`, but the AWS implementations ignore it. A stopped S3 upload keeps its socket open, and with `rename: false` it can still complete. A stopped AS2 start can still be accepted by AWS Transfer Family, and the retry then sends the file twice.

## Inputs
- WP-410 `packages/channels/src/s3/client.ts` and `packages/channels/src/as2/transport.ts`, where `signal` is an optional parameter.
- `packages/adapters-aws/src/s3-channel-client.ts` and `packages/adapters-aws/src/as2-transfer-transport.ts`.
- The reviews of #188.

## Deliverables
- Both methods take the signal and pass it to the AWS SDK as `abortSignal`. The SDK does not retry after an abort.
- An abort rejects as WP-410's callers expect, so the deliver stage still reports `CHANNEL_UNREACHABLE`.
- The README states what remains: a request that AWS accepted before the abort cannot be taken back, so an AS2 file can still be sent twice in that short window.

## Acceptance criteria
- [ ] AC1 An S3 `put` whose signal aborts part way rejects within a second, closes its connection, and leaves no object under the key, with and without `rename` (REQ-ENG-006).
- [ ] AC2 `startSend` whose signal aborts before AWS answers cancels the request and is not retried by the SDK (REQ-ENG-003).
- [ ] AC3 A signal that is already aborted sends no request.
- [ ] AC4 Without a signal, or when it never aborts, both methods behave as before.

## Test plan
- Unit tests with a stub HTTP handler that stalls and counts requests; the S3 test server of the integration tests for AC1.

## Out of scope
- Finding out after an abort whether AWS accepted an AS2 transfer.
- `packages/channels`, which WP-410 finished.

## Size
About 200 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
