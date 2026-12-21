# WP-401: Channel framework, settings schemas, secrets, test connection
Phase: P4 · Packages: packages/channels (new) · Depends on: WP-003, WP-004, WP-010
Requirements: REQ-CH-001 (placeholder templates), REQ-CH-002 (generic poll loop), REQ-CH-004, REQ-CH-005, REQ-CH-007, REQ-CH-011 (failure count, last success), REQ-DB-004, REQ-DB-006, REQ-SEC-003, REQ-CON-003, REQ-CON-004, REQ-CON-006, REQ-CON-008, REQ-SCR-013, REQ-ENG-006 (temp-name upload rule in the outbound suite)

## Goal
`packages/channels` exists and holds everything every channel type shares: the section 11 adapter interfaces, a registry that also registers each type's settings schema with the domain `ChannelSettingsRegistry` (Q-009), secret handling through the `SecretStore` port, error mapping to the catalogue codes, the `testChannel` runner, the poller lease and poll memory (Q-049), the generic poll loop of REQ-CH-002, outbound filename templates, a fake adapter, and shared contract suites that every adapter in WP-402 to WP-407 runs against its twin. No real protocol is implemented here.

## Inputs
- Section 11 (adapter interfaces, channel table, REQ-CH-001 to 012); section 15 (REQ-SEC-003, role matrix row "Set channel secrets"); section 8 stage 1 and REQ-ENG-006; section 16 metric `ChannelPollFailures`.
- `packages/domain/src/config/channel.ts`: `ChannelSettingsRegistry`, `channelSettingsBaseSchema`; `packages/domain/src/config/secrets.ts`: `withoutSecretKeys`, `isSecretKey`, `redactSecrets`.
- `packages/ports`: `SecretStore` (unknown ref is `NOT_FOUND`), `TrackingStore` state methods (`getState`, `putState` with `expectVersion` and `ttlSeconds`, `deleteState`) and `allocateCounter`, `Clock`, `CompiledChannel` (`secretRef`, `filenameTemplate`, `settings`).
- `packages/domain/src/errors.ts`: `CHANNEL_AUTH`, `CHANNEL_UNREACHABLE`, `CHANNEL_REJECTED`, `CONFIG_INVALID`, `CONFLICT`.
- GraphQL `ChannelTestResult { ok, latencyMs, errorCode, message }` in `apps/api/schema.graphql` (frozen).
- Q-003 (adapter interfaces live in `packages/channels`), Q-009 (settings schemas live here), Q-025 (`keys.ts` rejects `#`), Q-049, Q-051 (answered: the readings stand).
- ADR-011 (no new runtime dependency in this package beyond `zod` and workspace packages).

## Deliverables
- `packages/channels/package.json` (MIT, ESM), `tsconfig`, Vitest config wired into Turborepo and `pnpm verify`.
- `src/types.ts`: `InboundChannelAdapter<S>`, `OutboundChannelAdapter<S>`, `IncomingFile` exactly as section 11, plus `ChannelCtx` (tenant id, channel, run id, clock, logger, abort signal), `OutgoingFile` (artifact id, filename, size, sha256, `open()`), `SendReceipt` (remote name, remote id when known, bytes, timestamps), `ChannelTestResult` matching the GraphQL type, and `Secrets` (`Record<string, string>`). Each adapter also declares `secretFields` (names and whether required) so the API and UI know the write-only fields (REQ-CH-004).
- `src/registry.ts`: `createChannelRegistry(settingsRegistry)`. Registering an adapter registers its settings schema with the domain registry; a type registers once per direction; lookup by type and direction; `types()` lists them. Settings schemas are strict Zod objects run through `withoutSecretKeys`.
- `src/secrets.ts`: `resolveSecrets(channel, secretStore, adapter)` validates the stored value against the adapter's `secretFields` and fails with `CONFIG_INVALID` naming missing field names only; a channel with no `secretRef` whose adapter needs secrets fails with `CONFIG_INVALID`; `validateSecretInput(type, value)` for the API's `setChannelSecret` (WP-502 calls it). Secret values never appear in errors, logs, or `details`.
- `src/errors.ts`: `toChannelError(error)` maps protocol failures to `SpurError` codes: authentication refused or unknown host key or certificate to `CHANNEL_AUTH`; DNS, connect, TLS handshake, timeout and reset to `CHANNEL_UNREACHABLE`; refusal of the file by the remote to `CHANNEL_REJECTED`; anything else to `INTERNAL`. Messages are safe (no hostnames with credentials, no payload).
- `src/test-connection.ts`: `testChannel(channel, deps)` resolves the adapter and secrets, runs `adapter.test` with a timeout, measures latency with the `Clock` port, and returns a `ChannelTestResult`; a thrown error becomes `ok: false` with the catalogue code in `errorCode` (REQ-CH-005).
- `src/state.ts`: `ChannelStateStore` (Q-049 reading) over `TrackingStore` state in a reserved namespace: `takeLease(channelId, holder, seconds)`, `renewLease`, `releaseLease`; `remember(channelId, remoteId, size, modifiedAt)` and `isRemembered`; `getLastListing` and `putLastListing`; `recordPollSuccess` and `recordPollFailure` returning the consecutive failure count and last success time. Remote ids are hashed before use as state keys (Q-025). A memory implementation for tests comes from the memory `TrackingStore`.
- `src/poll.ts`: `pollChannel(channel, deps)` with `deps = { registry, secrets, state, sink: ReceiveSink, clock, logger, runId }`. It takes the channel lease (skips with a result `skipped: lease-held` if another poller holds it), lists through `adapter.poll`, filters by glob or regex, skips files still being written (size unchanged since the stored previous listing, or older than `minAgeSeconds`), skips remembered files, applies `maxFilesPerPoll` and `maxConcurrency`, calls `sink.receive` for each file, and runs `afterStore` (delete, move, or leave and remember) only after `receive` resolves. A failed `receive` leaves the remote file untouched. It records success or failure and emits `ChannelPollFailures` through the logger's metric hook. It returns a summary (received, skipped by reason, failed).
- `src/sink.ts`: the `ReceiveSink` interface (Q-051 reading): `receive(tenantId, channel, file, opts) => Promise<{ artifactId, duplicate }>`, resolving only after bytes and artifact are committed.
- `src/filename.ts`: `renderFilename(template, values, deps)` for `{partner}`, `{messageType}`, `{controlRef}`, `{businessRef}`, `{artifactId}`, `{date:YYYYMMDD}`, `{time:HHmmss}` (from the `Clock` port in the channel's timezone) and `{counter:key}` (through an injected allocator that calls `TrackingStore.allocateCounter` with the artifact as owner, so a repeat returns the same number). Unknown placeholders and characters illegal in remote filenames fail with `CONFIG_INVALID` at validation time. Also `tempName(finalName)` for upload-then-rename.
- `src/common-settings.ts`: settings shared by every inbound type (`include` glob or regex, `minAgeSeconds`, `postAction`, `moveTo`, `maxFilesPerPoll`, `maxConcurrency`), composed into each type's schema.
- `testing/` (exported as `@spur/channels/testing`): a fake in-memory remote with inbound and outbound fake adapters (settable latency, failures and auth refusal), a reference `ReceiveSink` over the memory `BlobStore` and `TrackingStore` (store under `in/` first, then the artifact), and the contract suites `describeInboundChannel(make)` and `describeOutboundChannel(make)`.
- Contract suites cover: test connection success and typed failure; list, download and byte-exact content; post-actions; a file being written is skipped then picked up; outbound send writes the exact bytes under the final name, uploads to a temporary name and renames where the adapter declares `supportsRename`, and a repeat send of the same file to an existing final name of the same size is skipped (REQ-ENG-006).

## Acceptance criteria
- [ ] AC1 Registering an adapter registers its settings schema with the domain `ChannelSettingsRegistry`; `parse(type, settings)` then rejects settings that break the type schema and any secret-named key, with `CONFIG_INVALID` and issue paths; registering a type twice for one direction fails with `CONFLICT` (REQ-DB-004, REQ-DB-006, REQ-CON-003).
- [ ] AC2 `resolveSecrets` reads only through the `SecretStore` port; a missing required secret field fails with `CONFIG_INVALID` naming the field and not any value; a test captures every log line and error during secret resolution and asserts no secret value appears (REQ-CH-004, REQ-SEC-003, REQ-CON-008).
- [ ] AC3 `testChannel` returns `ok: true` with `latencyMs` measured by the test clock for a healthy fake; for auth refusal, unreachable host and timeout it returns `ok: false` with `errorCode` `CHANNEL_AUTH`, `CHANNEL_UNREACHABLE` and `CHANNEL_UNREACHABLE`, and a safe message (REQ-CH-005).
- [ ] AC4 `toChannelError` maps each failure class in the deliverables to its catalogue code; a table-driven test covers every class (REQ-CON-004).
- [ ] AC5 Two concurrent `pollChannel` calls for one channel: exactly one runs and the other returns `skipped: lease-held`; after the lease expires (test clock), a new poll runs (REQ-CH-007).
- [ ] AC6 With the fake remote: a file whose size changed since the previous listing is skipped and received on the next poll once stable; a file older than `minAgeSeconds` is received on first sight (REQ-CH-002).
- [ ] AC7 The post-action runs only after `sink.receive` resolves; when `receive` rejects, the remote file is unchanged and the poll records a failure (REQ-CH-002, NFR-08).
- [ ] AC8 With post-action `leave`, a received file is not received again on the next poll; after it is replaced with a different size or modified time, it is received again (REQ-CH-002, Q-049).
- [ ] AC9 Three consecutive failed polls report a consecutive failure count of 3 and emit `ChannelPollFailures` each time; one success resets the count and records the last success time (REQ-CH-011).
- [ ] AC10 `renderFilename` renders every placeholder of REQ-CH-001 except hook scripts; `{date}` and `{time}` follow the channel timezone with the test clock; `{counter:key}` rendered twice for the same artifact returns the same number; an unknown placeholder fails with `CONFIG_INVALID` (REQ-CH-001).
- [ ] AC11 The fake inbound and outbound adapters pass `describeInboundChannel` and `describeOutboundChannel`, including temp-name upload with rename and the skip of an existing final name with the same size (REQ-ENG-006).
- [ ] AC12 `packages/channels/src` imports no AWS SDK and no `Date.now()`; a test or lint rule enforces both (REQ-ARC-001, REQ-CON-006).
- [ ] AC13 Coverage of `packages/channels` is at least 80% lines and branches (section 17).

## Test plan
- Unit tests per module with Vitest, table-driven for error mapping and filename placeholders, property-based (fast-check) for glob and regex filters and filename rendering.
- `pollChannel` tests against the fake remote and the reference sink, with the memory `TrackingStore` and a test clock; concurrency test with two pollers.
- The contract suites run against the fake adapters here; WP-402 to WP-407 run them against twins.
- Test names carry ids, for example `REQ-CH-007 second poller skips while lease held`.

## Out of scope
- Any real protocol (WP-402 to WP-407).
- Hook-script filenames (REQ-CH-001 "or a hook script", REQ-SCR-012): they need the script runtime (P2) and belong with deliver (WP-307).
- The receive stage itself and `ReceiveSink`'s implementation: WP-302 (Q-051). REQ-CH-003 (duplicate policy) and REQ-CH-012 (archive copy) belong to WP-302 by the Q-051 decision.
- GraphQL resolvers `upsertChannel`, `setChannelSecret`, `testChannel` (WP-502) and channel forms (WP-509).
- Scheduling polls and fanning them out into runs (WP-309); alarms (WP-605); the AWS `SecretStore` adapter (WP-604).
- Editing any frozen contract. If the Q-049 reading cannot be built on the existing `TrackingStore` state methods, raise a change request and stop.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
