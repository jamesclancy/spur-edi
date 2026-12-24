# WP-313b: A tracking change hook on the local adapter sets (Q-280 point 2)
Phase: P3 · Packages: packages/adapters-aws (src/local-stack.ts, its tests, README), packages/adapters-local (src/create-adapters.ts, its tests, README), apps/worker (src/local/runtime.ts and its test), apps/api (src/local-adapters.ts and its test) · Depends on: WP-313, WP-310, WP-312
Requirements: REQ-ARC-002, REQ-ARC-006; section 4 "Local topology" ("Locally the tracking adapter hands changes to the indexer in-process"); Q-280 point 2 (decided 2026-12-24)

## Goal
Section 4 says the local tracking adapter hands its changes to the indexer in-process. Neither local adapter set lets a caller say where: `createLocalStackAdapters` (WP-313) builds its DynamoDB tracking store without the `onChange` option that `createDynamoTrackingStore` has, and `createAdapters('memory')` builds its memory tracking store without the `onChange` option that `createMemoryTrackingStore` has. So the local worker and the local API build a second tracking store, with the hook, and build the config snapshots again over it (`// SPEC-Q-280` in `apps/worker/src/local/runtime.ts` and `apps/api/src/local-adapters.ts`). When this package is done, both sets take an `onTrackingChange` option that they pass to their own tracking store. The apps use it, and the second store, the second DynamoDB client and the rebuilt snapshot store are gone.

Q-280 point 1 (one process per role under `dev:lite`, snapshots compiled at worker start, `spur run` against `pnpm dev` only) stays as decided. Its `// SPEC-Q-280` markers in `apps/worker/src/local/start.ts` and `apps/cli/src/connect.ts` are not touched.

## Inputs
- `packages/adapters-aws/src/local-stack.ts`: `LocalStackOptions` (`logger`, `startTimeoutMs`), `createLocalStackAdapters`, which builds `tracking` with `createDynamoTrackingStore` and `configSnapshots` as `new BlobConfigSnapshots({ blobs, tracking })`.
- `packages/adapters-aws/src/dynamo-item-table.ts`: the store's `onChange?: (records: TrackingChangeRecord[]) => void | Promise<void>`, awaited after each write, and `ReturnValues: 'ALL_OLD'` only when a hook is set.
- `packages/adapters-local/src/create-adapters.ts`: `createAdapters(runtime, env, { logger })`; `packages/adapters-local/src/tracking-memory.ts`: `onChange?: (records: TrackingChangeRecord[]) => void`, called without awaiting.
- `TrackingChangeRecord` from `@spur/ports` (frozen; used as is).
- `apps/worker/src/local/runtime.ts` `buildLocalRuntime` and `apps/api/src/local-adapters.ts` `createLocalApiAdapters`: today they build the indexer from the set's `search` and `clock` and then a second tracking store with `onChange: indexer`.
- `@spur/search` `createInProcessIndexer` (WP-312): never rejects; `idle()` waits for pending work.

## Deliverables
1. `LocalStackOptions.onTrackingChange?: (records: TrackingChangeRecord[]) => void | Promise<void>`. `createLocalStackAdapters` passes it to `createDynamoTrackingStore` as `onChange` when set, and leaves the option out when not, so a set without a hook reads no old images, as today. The set's `configSnapshots` stay over the set's own tracking store.
2. `createAdapters` options gain `onTrackingChange?: (records: TrackingChangeRecord[]) => void`. For `memory` it is passed to `createMemoryTrackingStore` as `onChange`. For `local` and `aws` the call still throws as today; the option changes nothing there.
3. The hook is called with the records of the set's own tracking store, so a caller can bind it to an indexer built from the set's `search` and `clock` after the set is returned (a closure over a variable assigned once the set exists). The doc comments of both functions say so, and that no tracking change is made while the set is built.
4. `apps/worker/src/local/runtime.ts` and `apps/api/src/local-adapters.ts` use the option for `local` and `memory`. They no longer call `createDynamoTrackingStore`, `createLocalDynamoClient`, `createDocumentClient`, `parseLocalStackEnv` or (for tracking) `createMemoryTrackingStore`, and no longer build `BlobConfigSnapshots`. Their `close()` waits for the indexer, then closes the set, as today. The worker's `memory` runtime still swaps in its folder blob store and node-cron schedules (WP-310). The two `// SPEC-Q-280` markers about the missing hook are removed.
5. The adapters-aws and adapters-local READMEs mention the option in their adapter-set sections.

## Acceptance criteria
- [ ] AC1 `createLocalStackAdapters(env, { onTrackingChange })` against the compose stack: a `createArtifact` through the set's `tracking` calls the hook once with a record for that artifact, and the call resolves only after a hook that returns a promise has settled (section 4 local topology, REQ-ARC-002).
- [ ] AC2 Without the option, the local set's tracking store behaves as today and sends no `ReturnValues: 'ALL_OLD'` (unit test with a mocked DynamoDB client) (REQ-ARC-002).
- [ ] AC3 `createAdapters('memory', env, { onTrackingChange })`: a write through the set's `tracking` calls the hook with its records; without the option nothing changes; `createAdapters('local' | 'aws', …, { onTrackingChange })` still throws `CONFIG_INVALID` as today (REQ-ARC-002).
- [ ] AC4 The local worker runtime and the local API adapters, for both `local` and `memory`, return `adapters.tracking` identical (`===`) to the set's own tracking store and `adapters.configSnapshots` identical to the set's own snapshot store; an artifact written through `adapters.tracking` is found in `adapters.search` after `indexer.idle()` (section 4 local topology, Q-280 point 2).
- [ ] AC5 A snapshot published through the API's local `configSnapshots` is read by the worker's local `configSnapshots` against the same compose stack, as before (REQ-ARC-006).
- [ ] AC6 No `SPEC-Q-280` marker about the change hook is left in `apps/worker/src/local/runtime.ts` or `apps/api/src/local-adapters.ts`; the markers in `apps/worker/src/local/start.ts` and `apps/cli/src/connect.ts` stay; no AWS SDK import outside `packages/adapters-aws` and `infra/` (lint boundary, REQ-ARC-001).

## Test plan
- `packages/adapters-aws/test/local-stack.test.ts` (mocked clients) for AC2; `test/int/local-stack.int.test.ts` for AC1.
- `packages/adapters-local` create-adapters test for AC3.
- `apps/worker/test/local/` and `apps/api/test/local-adapters.test.ts` for AC4 (memory in unit tests, `local` in the integration job) and AC5.
- Test names carry the ids, for example `Q-280 AC4 the local runtime uses the set's own tracking store`.

## Out of scope
- Q-280 point 1 (sharing state across `dev:lite` processes, `spur run` under `dev:lite`, the mock OIDC server): decided as option a, documented limits stay.
- Any change to `TrackingStore`, `TrackingChangeRecord` or `packages/ports/src` (frozen).
- The AWS adapter set and the DynamoDB Streams indexer (WP-604, WP-312).

## Size
About 300 to 500 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
