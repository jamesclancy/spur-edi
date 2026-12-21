# WP-402: `s3` and `localdir` channels
Phase: P4 · Packages: packages/channels, packages/adapters-aws (S3 channel client only) · Depends on: WP-401, WP-002, WP-003
Requirements: REQ-CH-001, REQ-CH-002, REQ-CH-005, REQ-ENG-006, REQ-ARC-001, REQ-ARC-005; section 11 rows `s3` and `localdir`; section 8 run mode "Event"

## Goal
Two channel types work in both directions and on both inbound paths. `s3` reads and writes a bucket prefix: inbound by S3 event, or by polling where the store has no bucket events (the local S3 server, Q-012); outbound by put. `localdir` watches a folder for inbound files and writes outbound files, for development only. Both pass the WP-401 contract suites against their local twins, and the event path hands exactly the pushed file to the `ReceiveSink`.

## Inputs
- Section 11 (`s3`, `localdir` rows, REQ-CH-001, REQ-CH-002); section 7 object layout (`t/<tenantId>/inbox/<channelId>/<uploadId>` push drop zone); section 8 run modes (Event: "Receives exactly that file").
- WP-401: adapter interfaces, registry, `pollChannel`, `ReceiveSink`, contract suites, common inbound settings.
- WP-002 compose file: the local S3-compatible server and its pinned image (`versity/versitygw`), bucket bootstrap.
- Q-012 (local S3 server may lack bucket events, then the twin polls); Q-050 (`@aws-sdk/client-s3` lives in `adapters-aws` only, recorded in the ADR-011 P4 table); Q-051.

## Deliverables
- `packages/channels/src/s3/`: settings schema (bucket, prefix, region, optional endpoint override for local, inbound `include` and post-action, outbound key prefix), inbound adapter (`poll` lists the prefix; `afterStore` deletes, moves to a prefix, or leaves and remembers), outbound adapter (put under a temporary key, then copy to the final key and delete the temporary one, or a single put when the settings say rename is not wanted), `test` (list one key or head the bucket).
- `packages/channels/src/s3/client.ts`: the `S3ChannelClient` interface the adapter depends on (list, get stream, put, copy, delete, head). `packages/channels` imports no AWS SDK.
- `packages/adapters-aws/src/s3-channel-client.ts`: the AWS SDK v3 implementation, with endpoint and path-style overrides for the local S3 server (Q-050).
- `packages/channels/src/s3/event.ts`: `parseS3Event(event)` turns an S3 event notification record for a key under `t/<tenantId>/inbox/<channelId>/<uploadId>` into `{ tenantId, channelId, key }`, validated with Zod; keys outside the inbox layout are rejected. `receiveS3Object(parsed, deps)` builds one `IncomingFile` and calls the sink once.
- `packages/channels/src/localdir/`: settings schema (folder path, inbound `include` and post-action, outbound folder), inbound adapter that lists the folder for polls, a folder watcher (`node:fs` watch with a periodic rescan as fallback) that feeds the same receive path as events, outbound adapter (write to a temporary name in the same folder, then rename), `test` (folder exists, readable or writable).
- Registration of both types in the channel registry.
- Integration tests with Testcontainers against the local S3 server image pinned in `docker/compose.yaml`.

## Acceptance criteria
- [ ] AC1 `s3` inbound, poll path: against the local S3 server, a file put under the channel prefix is received once with byte-exact content, and the post-action runs only after the sink resolves (REQ-CH-002, "poll path").
- [ ] AC2 `s3` inbound, event path: `parseS3Event` on a sample notification for an inbox key calls the sink exactly once for that key; a record for a key outside `t/<tenantId>/inbox/<channelId>/` is rejected with `CONFIG_INVALID`; a malformed event is rejected by Zod ("event path").
- [ ] AC3 `s3` outbound: a send writes the exact bytes under the rendered final key through a temporary key; a second send of the same file where the final key exists with the same size is skipped (REQ-CH-001, REQ-ENG-006).
- [ ] AC4 `localdir` inbound, event path: a file written into the watched folder is received once after it stops growing; a rescan after a missed watch event still receives it ("event path", REQ-CH-002).
- [ ] AC5 `localdir` inbound, poll path, and outbound: both pass `describeInboundChannel` and `describeOutboundChannel`; outbound writes via a temporary name and rename (REQ-ENG-006).
- [ ] AC6 `s3` inbound and outbound pass the WP-401 contract suites against the local S3 server.
- [ ] AC7 `test` for `s3` returns `CHANNEL_AUTH` for wrong credentials and `CHANNEL_UNREACHABLE` for a closed endpoint; `test` for `localdir` returns `CONFIG_INVALID` or `CHANNEL_UNREACHABLE` for a missing folder (REQ-CH-005).
- [ ] AC8 No AWS SDK import outside `packages/adapters-aws` (REQ-ARC-001).

## Test plan
- Unit tests for settings schemas and `parseS3Event` with recorded sample notifications written for this repo.
- Integration tests (integration tag) against the local S3 server with Testcontainers, and against a temporary folder for `localdir`.
- Contract suites from WP-401 run for both types.

## Out of scope
- S3 event wiring in CDK and the `job-ingest` Lambda (WP-602); the receive stage itself (WP-302).
- Cross-account bucket policies and KMS for partner buckets (P6).
- Any other channel type.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
