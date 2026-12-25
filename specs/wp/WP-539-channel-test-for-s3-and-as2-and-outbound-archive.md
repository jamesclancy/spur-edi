# WP-539: Connection test for s3 and as2 in the API, and archive copies on send
Phase: P4 · Packages: apps/api (`src/channel-registry.ts`, `src/wiring.ts`, `src/config.ts`, their tests and test fakes), packages/engine (`src/deliver/stage.ts`, the archive helpers now in `src/receive/objects.ts`, which may move to a shared `src/archive.ts`, their tests) · Depends on: WP-302, WP-307, WP-402, WP-407, WP-531
Requirements: REQ-CH-005, REQ-CH-012, REQ-SEC-012, REQ-CON-008, REQ-ENG-006, REQ-BLOB-001; section 7 `channel.archive` and `archive/`; section 11 (every channel has a connection test); section 13 `testChannel`; Q-051, Q-269 point 3, Q-302 point 1, Q-665 and Q-666 (decided 2026-12-25), Q-667

Holdout fix for gates G4 and G5 (set B findings HB-1 and HB-2), decided by the spec owner on 2026-12-25.

## Goal
`testChannel` on an `s3` or `as2` channel really connects: the API's channel registry gets the same clients as the worker of the same runtime, so a good `s3` bucket and credentials answer `ok: true` with a latency, and refused credentials answer `CHANNEL_AUTH`, instead of an immediate `CONFIG_INVALID` (Q-666). And an outbound channel with `archive` on copies every file it delivers to `t/<tenantId>/archive/<channelId>/<yyyy>/<mm>/<filename>`, as receive already does for inbound files (Q-665). No frozen contract changes.

## Inputs
- `apps/api/src/channel-registry.ts`: `notWired`, which registers `s3` and `as2` with throwing clients; `apiChannelRegistry` is used by `wiring.ts` for `testChannel` and the API's run functions (Q-302 point 1: one registry), and by tests (`test/fakes.ts`, `destination-wiring.test.ts`, `entry-points.test.ts`, `http-in-engine.test.ts`, `bundles.int.test.ts`).
- `apps/worker/src/local/channels.ts` `buildLocalChannelRegistry`: the worker registers `s3` under `local` only, with `createAwsS3ClientFactory()` and `allowEndpointOverride: true`, and `as2` on `LocalAs2Transport` (stub root `SPUR_AS2_STUB_DIR`) under `local` and `memory`. The API must match it, so `testChannel` and `runRoute` agree with what the worker can do.
- `packages/adapters-aws`: `createAwsS3ClientFactory` (already an `apps/api` dependency); its errors are classified by `s3-errors.ts` into `ChannelFailure` kinds that `toChannelError` maps to `CHANNEL_AUTH`, `CHANNEL_UNREACHABLE` and so on.
- `packages/channels`: `createS3InboundAdapter.test` (lists one key), `createS3OutboundAdapter.test` (`headBucket`); `createAs2OutboundAdapter.test` (`describeConnector`) and `createAs2InboundAdapter.test` (`inbox.check`); `LocalAs2Transport.describeConnector` checks the stub's `outbox/` and throws a localdir failure when it is not usable; `createLocalAs2Inbox`.
- `apps/worker/src/local/env.ts` `SPUR_AS2_STUB_DIR` (default `docker/as2-stub`, resolved); `pnpm dev` and the holdout runner already put it in the API's environment (`dev-env.ts`, `tools/holdout-runner/src/local/env.ts` `scenarioStackEnv`).
- `packages/engine/src/receive/objects.ts`: `archiveKey` (sanitised name, cut at 200 characters, `yyyy/mm` folder) and `archiveCopy` (same bytes are not copied twice; other bytes go to `<filename>.<artifactId>`, Q-269 point 3); `receive/sink.ts` calls them when `channel.archive`.
- `packages/engine/src/deliver/stage.ts`: `attempt` renders the filename (`nameOf`), reads the bytes in `outgoingFile` (which already writes the `as2` object copy with `putOnce` before the send), then calls `adapter.send`.
- `packages/engine/src/dry-run/index.ts`: a dry run turns `archive` off for its channel.

## Deliverables
1. **API registry clients (HB-1, Q-666).** `apiChannelRegistry` takes the `s3` client factory and the `as2` transport, inbox and object-key resolution as required options; `notWired` and the "wired with WP-604" comment go. `wiring.ts` passes, by `SPUR_RUNTIME`:
   - `local`: `s3` with `createAwsS3ClientFactory()` and `allowEndpointOverride: true` (as the worker); `as2` with `LocalAs2Transport` on the stub root, the API's `blobs`, `clock` and logger, MDN events into the API's tracking store, `tracking` for the object key, and `createLocalAs2Inbox(stubRoot)` as inbox.
   - `memory`: `as2` as under `local`; `s3` stays registered for settings, but its client throws `CONFIG_INVALID` "s3 channels need SPUR_RUNTIME=local" (the `memory` worker has no `s3` either, so `testChannel` must not answer `ok` for a channel nothing can poll).
   - `aws`: unchanged in practice, since `createAdapters('aws')` throws until WP-604; a comment and the required options make WP-604 pass `createAwsS3ClientFactory()` without the endpoint override and `AwsAs2TransferTransport`.
2. **API environment.** `apiEnvSchema` gains `SPUR_AS2_STUB_DIR` with the worker's default and resolution. An unusable stub folder does not stop the API: the `as2` test answers the transport's typed error (as the worker does), and no path is logged or returned (REQ-CON-008).
3. **Archive on send (HB-2, Q-665, Q-667).** The archive helpers move to one engine module used by receive and deliver (receive's behaviour unchanged). In `deliver`, when the outbound channel's `archive` is true, after the filename is rendered and the bytes are read and before `adapter.send`, the stage calls `archiveCopy` with `archiveKey(tenantId, channel.id, artifact.createdAt, filename)` and the file's bytes, `artifactId` and SHA-256. A failed archive write fails the attempt before the upload, like any retryable error before the send. A repeated attempt or a resend of the same bytes under the same name writes no second object; other bytes under the same name in the same month go to `<filename>.<artifactId>`. Marked `// SPEC-Q-667` until Q-667 is decided; if the owner decides otherwise, the builder follows the decision.
4. **Markers.** `// Q-665` and `// Q-666` where the decisions are coded.

## Acceptance criteria
- [ ] AC1 Under `SPUR_RUNTIME=local`, `testChannel` on an inbound and an outbound `s3` channel pointing at the local S3 server with good credentials answers `ok: true`, `errorCode: null` and a numeric `latencyMs`; the test proves the server was called (REQ-CH-005, Q-666).
- [ ] AC2 The same channels with credentials the server refuses answer `ok: false` with `CHANNEL_AUTH`; a bucket that does not exist answers a typed error that is not `CONFIG_INVALID` from a missing client; neither message contains a secret (REQ-CH-005, REQ-CH-004).
- [ ] AC3 Under `local` and `memory`, `testChannel` on an outbound `as2` channel with a usable stub folder answers `ok: true`; on an inbound `as2` channel likewise; with an unusable stub folder both answer `ok: false` with a typed error whose message names no path (REQ-CH-005, REQ-CON-008).
- [ ] AC4 Under `memory`, `testChannel` on an `s3` channel answers `CONFIG_INVALID` naming the runtime, and saving an `s3` channel still works (REQ-CH-005, Q-302 point 1).
- [ ] AC5 Under `aws` the destination policy still applies to every host-based type as WP-531 built it, and `s3` keeps refusing the `endpoint` setting outside `local` (REQ-SEC-012).
- [ ] AC6 An outbound file delivered on a channel with `archive` on has a copy at `t/<tenant>/archive/<channel>/<yyyy>/<mm>/<filename>` (month of the file artifact's creation, rendered filename) with the delivered bytes; with `archive` off there is none (REQ-CH-012, Q-665).
- [ ] AC7 A delivery retried after a failed send, and a resend of the same bytes under the same name, leave one archive object; a different file with the same name in the same month is archived under `<filename>.<artifactId>` (REQ-CH-012, REQ-BLOB-001, Q-269 point 3).
- [ ] AC8 A failing archive write (fake blob store) fails the attempt before the adapter is called: nothing is uploaded, the attempt records `NOT_SENT` and is retried by the normal backoff, so no file is sent twice (REQ-ENG-006, Q-667).
- [ ] AC9 Archive copies on send for every outbound type, including `as2` (whose `out/` object copy is unchanged), and a dry run writes no archive copy (REQ-CH-012).
- [ ] AC10 Receive behaviour is unchanged: the existing WP-302 archive tests pass unmodified (REQ-CH-012).

## Test plan
- `apps/api` unit tests for `apiChannelRegistry` with fake client factories and transports (AC3, AC4, AC5), and the wiring test for which clients each runtime passes.
- `apps/api` integration test on the local S3 server of the compose stack, under the integration tag, for AC1 and AC2 (as the worker's `s3` tests do); the holdout runner is not used.
- `packages/engine` unit tests of the deliver stage with the memory adapters for AC6 to AC9; the archive key is checked by listing the blob store.
- Test names carry the ids, for example `REQ-CH-012 Q-665 an outbound file on an archiving channel is copied to the archive`.

## Out of scope
- The `aws` adapter set and the `aws` worker registry (WP-604).
- Archive retention and lifecycle rules (infra, REQ-BLOB-003); the `http-out` stored response, which goes through the receive sink and follows its rules.
- Any change to `packages/ports/src`, `packages/db/schema`, `apps/api/schema.graphql` or other frozen contracts. If one turns out to be needed, write a CR and stop.

## Size
About 600 to 900 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
