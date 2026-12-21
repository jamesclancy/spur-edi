# WP-407: `as2` channel via Transfer Family, with a local stub
Phase: P4 · Packages: packages/channels, packages/adapters-aws (Transfer Family AS2 transport only) · Depends on: WP-401, WP-402, WP-010
Requirements: REQ-CH-005, REQ-CH-010, REQ-ARC-001, REQ-ARC-005; section 11 row `as2`

## Goal
The `as2` channel sends and receives AS2 messages without Spur implementing AS2 itself: in AWS, Transfer Family profiles, agreements and connectors do the protocol work, referenced by id in channel settings (REQ-CH-010). Outbound sends start a connector transfer of the stored outbound object; inbound files land in the tenant inbox and are received like other pushed files; MDN results are recorded on the outbound artifact. Locally, a folder stub stands in for Transfer Family, produces a synthetic MDN, and drives the same code paths, so the BigBox persona (WP-408) runs offline.

## Inputs
- Section 11 (`as2` row: "Transfer Family AS2 server, agreements and connectors"; local twin "Folder stub"; REQ-CH-010); section 7 object layout (`out/` key carries the file artifact id; inbox prefix); section 8 deliver stage and artifact status table.
- WP-401: adapter interfaces, registry, error mapping, `ReceiveSink`, contract suites. WP-402: the inbox event path (`parseS3Event`, `receiveS3Object`) and the folder watcher, reused for inbound AS2 files.
- `packages/ports`: `TrackingStore.getArtifact` and `appendEvents` (WP-010).
- Public RFC 4130 (AS2) for vocabulary only; AWS Transfer Family documentation for the API.
- Q-050 (`@aws-sdk/client-transfer` in `adapters-aws` only, recorded in the ADR-011 P4 table; no OpenAS2), Q-053 (MDN recording; answered: the reading stands), Q-051.

## Deliverables
- `packages/channels/src/as2/settings.ts`: `connectorId` (outbound), `agreementId` and `serverId` (inbound), `localProfileId`, `partnerProfileId`, optional `mdnExpected` (default true). Ids are validated for shape only. No secret fields: certificates live in Transfer Family.
- `packages/channels/src/as2/transport.ts`: the `As2Transport` interface (`startSend(connectorId, objectKey)` returning a transfer id; `describeConnector(connectorId)` for `test`). `packages/channels` imports no AWS SDK.
- `packages/adapters-aws/src/as2-transfer-transport.ts`: the AWS SDK v3 Transfer Family implementation (Q-050).
- `packages/channels/src/as2/outbound.ts`: `send` starts a transfer of the outbound file's stored object (the `out/` key) through the connector and returns a receipt with the transfer id; Transfer Family errors map through `toChannelError` (access denied to `CHANNEL_AUTH`, throttling and service errors to `CHANNEL_UNREACHABLE`, validation errors to `CHANNEL_REJECTED`).
- `packages/channels/src/as2/mdn.ts`: `handleAs2Event(event, deps)` validates a Transfer Family AS2 status event with Zod, derives tenant id and file artifact id from the outbound object key (section 7 `t/<tenantId>/out/.../<fileArtifactId>`), checks the artifact exists for that tenant, and appends one artifact event per Q-053: `info` with code `AS2_MDN` for a positive MDN, `error` with code `CHANNEL_REJECTED` for a negative or failed one, `data` with MDN status and message id. Repeated events for one transfer append nothing new (idempotent by transfer id in the event data). Events for unknown keys are logged and dropped.
- `packages/channels/src/as2/inbound.ts`: inbound AS2 files arrive as objects under the channel's inbox prefix and go through the WP-402 receive path; the adapter adds AS2 metadata (sender and receiver AS2 ids, message id when present) to `IncomingFile.meta`.
- `packages/channels/src/as2/local-stub.ts`: a `LocalAs2Transport` writing each sent file and a manifest to `<stubRoot>/outbox/<connectorId>/`, then calling `handleAs2Event` with a synthetic positive MDN event (configurable to negative or none for tests and the Chaos Partner); inbound files dropped into `<stubRoot>/inbox/<channelId>/` are received through the WP-402 folder watcher.
- `test`: `describeConnector` for outbound, a configuration check for inbound; latency and typed errors.
- Registration of `as2` (in and out) in the channel registry.

## Acceptance criteria
- [ ] AC1 Outbound with the local stub: `send` writes the exact bytes and a manifest to the stub outbox for the configured connector and returns a receipt with a transfer id ("send").
- [ ] AC2 Inbound with the local stub: a file dropped in the stub inbox is received once through the sink with AS2 metadata in `meta` ("receive").
- [ ] AC3 A synthetic positive MDN appends one `info` event with code `AS2_MDN` on the outbound file artifact; a negative MDN appends one `error` event with code `CHANNEL_REJECTED`; artifact status is unchanged in both cases; the same event delivered twice appends once ("MDN status recorded", REQ-CH-010, Q-053).
- [ ] AC4 `handleAs2Event` rejects a malformed event (Zod) and drops an event whose object key is outside `t/<tenantId>/out/`, writing nothing.
- [ ] AC5 The Transfer Family transport, with the SDK client stubbed, calls the start-transfer API with the connector id from settings and the outbound object key, and maps access-denied, throttling and validation errors to `CHANNEL_AUTH`, `CHANNEL_UNREACHABLE` and `CHANNEL_REJECTED` (REQ-CH-010, REQ-CH-005).
- [ ] AC6 Settings carry only Transfer Family ids; a settings object with any certificate or key material is rejected with `CONFIG_INVALID` (REQ-CH-010, REQ-DB-006).
- [ ] AC7 `as2` outbound with the local stub passes `describeOutboundChannel` (rename checks skipped), and inbound passes `describeInboundChannel`.
- [ ] AC8 No AWS SDK import outside `packages/adapters-aws` (REQ-ARC-001).

## Test plan
- Unit tests for settings, event validation and key parsing with event samples written for this repo from the AWS documentation's field descriptions.
- Local-stub tests with a temporary folder, the memory `TrackingStore` and the reference sink.
- `adapters-aws` unit tests with a stubbed Transfer client; no real AWS (that is WP-604).

## Out of scope
- Creating Transfer Family servers, profiles, agreements, connectors, certificates and the EventBridge rule (WP-602); naming the Lambda that receives MDN events (Q-053).
- Implementing AS2, S/MIME or MDN signing in Spur; an OpenAS2 container (Q-050).
- Changing artifact status on a negative MDN (Q-053).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
