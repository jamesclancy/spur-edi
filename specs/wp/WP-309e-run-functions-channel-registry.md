# WP-309e: The run functions get the real channel registry (Q-302 point 1)
Phase: P3 · Packages: packages/engine (src/receive/sink.ts `ReceiveDeps`, src/runs/receive.ts, src/runs/index.ts, tests), apps/api (src/wiring.ts, src/sources/), apps/worker (src/local/: start.ts and a shared registry builder), apps/cli (src/connect.ts) · Depends on: WP-309d, WP-310, WP-504b
Requirements: REQ-API-009, REQ-CH-002, REQ-CH-007, REQ-ARC-002, NFR-09; section 8 "Run modes" (Manual); section 11 channel types table; section 13 `runRoute`; Q-256, Q-300, Q-302 point 1 (decided 2026-12-24)

## Goal
The spec owner decided Q-302 on 2026-12-24. Point 1 accepted for now that `runRoute`, without a channel registry, counts every inbound type except `http-in` and `as2` as pollable (`PUSH_ONLY_TYPES` in `packages/engine/src/runs/receive.ts`, SPEC-Q-302), and asked for a follow-up that passes the real registry to the run functions in the API, the local worker and the CLI, and removes the fallback list. When this is done, every caller of `createRunFunctions` passes a `ChannelRegistry`, `ReceiveDeps.channels` is required, `pollableChannels` decides only from the registry (a type polls when its inbound adapter has `poll`), and the fallback list is gone. A route fed only by channels whose adapters cannot poll is refused with `CONFIG_INVALID` and no run (Q-300 point 1) in every caller.

## Inputs
- `packages/engine/src/receive/sink.ts` `ReceiveDeps` (`channels?: EngineDeps['channels']`); `packages/engine/src/runs/index.ts` `createRunFunctions(deps: ReceiveDeps)`; `packages/engine/src/runs/receive.ts` `PUSH_ONLY_TYPES`, `pollableChannels`, `runRoute`; `packages/engine/src/runs/ingest.ts` (uses `deps.channels`, which `EngineDeps` always has).
- Callers: `apps/api/src/wiring.ts` (builds `apiChannelRegistry(...)` for `realSources` and passes `engine: { adapters, log, metrics }` without it), `apps/api/src/sources/index.ts` and `apps/api/src/sources/monitoring.ts` (`createRunFunctions(deps.engine)`), `apps/worker/src/local/start.ts` (builds `channels` for `createWorker`, then `createRunFunctions({ adapters, log, metrics })` without it), `apps/cli/src/connect.ts` `runTargetOf` (`createRunFunctions({ adapters, ... })` over `buildLocalRuntime`).
- `apps/api/src/channel-registry.ts` `apiChannelRegistry`; `@spur/channels` `createChannelRegistry`, `register*Channel`; adapters with `poll`: `localdir`, `s3`, `sftp`, `ftp`/`ftps`, `imap`, `pop3`, `ses-in`, and `as2` only with a local stub inbox.
- `packages/engine/test/runs/manual.test.ts` (`SPEC-Q-302 WP-309d AC4 without a channel registry ...`).

## Deliverables
1. **Engine.** `ReceiveDeps.channels` becomes required (`ChannelRegistry`). `pollableChannels(config, route, registry)` takes a registry, not `undefined`, and keeps a channel when `registry.inbound(type)?.poll` exists. `PUSH_ONLY_TYPES` and its comment are removed; the doc comments of `runRoute` and `pollableChannels` say the registry decides. No `SPEC-Q-302` marker for point 1 is left (the point 2 marker in `runs/ingest.ts` stays: that reading was accepted as built).
2. **API.** `wiring.ts` builds the `apiChannelRegistry` once and passes the same instance to `realSources` as `channelRegistry` and in `engine` as `channels`; the sources' engine deps type requires it. Any test double of the engine deps passes a registry.
3. **Local worker.** A function in `apps/worker/src/local/` builds the local registry (`localdir` always, `s3` with the endpoint override when `SPUR_RUNTIME=local`), and is exported from `@spur/worker/local`. `start.ts` uses it once and passes the same instance to `createWorker` and to `createRunFunctions`.
4. **CLI.** `runTargetOf` passes the registry from deliverable 3 for the runtime it connects to, so `spur run <routeCode>` refuses a route the `pnpm dev` worker cannot poll exactly as that worker would decide.
5. Every other `createRunFunctions` caller (tests, tools) passes a registry; the type check enforces it.

## Acceptance criteria
- [ ] AC1 `createRunFunctions` does not compile without `channels`; `PUSH_ONLY_TYPES` no longer exists; `pollableChannels` keeps exactly the route's active inbound channels whose registered adapter has `poll`, in leg `seq` order, each once (Q-302 point 1, Q-300).
- [ ] AC2 With a registry whose `s3` adapter has `poll`, a route fed only by an `s3` channel starts a `MANUAL` run; with a registry whose `ses-in` adapter has no `poll` (test registry), a route fed only by `ses-in` is refused with `CONFIG_INVALID` and no run is written (Q-300 point 1, REQ-API-009).
- [ ] AC3 A route fed only by a channel type the registry does not register is refused with `CONFIG_INVALID` and no run is written (Q-300 point 1).
- [ ] AC4 Through the API (GraphQL `runRoute` over the wiring's sources with the memory adapter set), a route fed only by `http-in` is refused with `CONFIG_INVALID`, and a route fed by `localdir` (non-production) returns a run with trigger `manual` (section 13 `runRoute`, REQ-API-009).
- [ ] AC5 The local worker's run functions and its stage handlers use the same registry instance (a test on the local start or on the exported builder), and an `s3` route is pollable under `SPUR_RUNTIME=local` and refused under `memory` (REQ-ARC-002).
- [ ] AC6 `spur run <routeCode>` for a route fed only by `http-in` exits with the `CONFIG_INVALID` message and writes no run; for a `localdir` route it starts the run as before (WP-310 tests still pass).
- [ ] AC7 WP-309d's acceptance tests still pass, with the "without a channel registry" test rewritten to pass a registry; the redelivery rule of Q-302 point 2 is unchanged.

## Test plan
- Engine unit tests in `packages/engine/test/runs/` with small test registries (AC1 to AC3).
- API tests over the real wiring with the memory adapter set (AC4); worker local-start or builder test (AC5); CLI tests beside the existing `spur run` tests (AC6).
- Test names carry the ids, for example `REQ-API-009 Q-302 AC2 an s3-only route polls when its adapter can`.

## Out of scope
- Q-302 point 2 (accepted as built).
- Which channel types each process registers beyond what it registers today; the AWS worker entries and AWS clients (WP-604).
- Any change to `ChannelRegistry`, the adapters or `apps/api/schema.graphql`.

## Size
About 250 to 450 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
