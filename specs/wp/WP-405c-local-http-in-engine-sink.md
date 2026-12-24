# WP-405c: `http-in` on the local API hands files to the engine
Phase: P4 · Packages: apps/api (src/wiring.ts, src/local-adapters.ts if needed, and their tests) · Depends on: WP-405, WP-302, WP-310, WP-309e
Requirements: REQ-CH-003, REQ-CH-008, REQ-API-010, REQ-ARC-005, NFR-08; section 8 stage 1 (receive) and run mode "Event" ("http-in POST ... receives exactly that file"); section 17 holdout set B (G4)

## Goal
A file posted to `POST /inbound/{tenant}/{channel}` on the local API is received by the engine, as on AWS: stored, given a run with trigger `event`, and handed to the ingest job, so it is parsed, translated and delivered. Today `createInboundHandler` in `apps/api/src/wiring.ts` passes the WP-401 reference sink from `@spur/channels/testing`, which stores the bytes and creates the artifact but sends no job ("The engine's receive sink (WP-302) replaces the reference sink when it lands"). So on `pnpm dev` an `http-in` file never moves past `received`, and no holdout scenario on an `http-in` channel can pass.

## Inputs
- `apps/api/src/wiring.ts` (`createInboundHandler`, `startLocalApi`), `apps/api/src/node-adapter.ts` (route), the API's engine dependencies (`engine: { adapters, log, metrics }`, Q-302).
- `packages/engine/src/receive/sink.ts` (`createReceiveSink(deps)`), its duplicate policies (REQ-CH-003, WP-405b) and archive copy (REQ-CH-012).
- WP-405 handler contract: `202` only after the sink resolves; `409` for a reused `Idempotency-Key` with another body.

## Deliverables
- `createInboundHandler` uses the engine's receive sink (`createReceiveSink`) over the API's local adapter set, with the API's channel registry (WP-309e), instead of the reference sink. The API stops importing `@spur/channels/testing` outside tests.
- The run and ingest job go to the API's job queue (the queue the local adapter set already holds), so whichever local worker consumes that queue processes the file.
- The handler's behaviour for auth, size, content type and idempotency is unchanged.

## Acceptance criteria
- [ ] AC1 With the memory adapter set, a valid `http-in` POST returns `202` with an artifact id, and the artifact has a run with trigger `event` and an ingest job on the queue; a worker built on the same adapters takes it to `sent` on a `localdir` outbound leg (REQ-CH-008, section 8 "Event").
- [ ] AC2 A repeat with the same `Idempotency-Key` and body returns the same artifact id and sends no second job; a different body returns `409` (REQ-CH-008).
- [ ] AC3 A file repeated within the duplicate window, with a new idempotency key, follows the channel's duplicate policy (`skip`, `error` `DUPLICATE_FILE`, `allow`) (REQ-CH-003).
- [ ] AC4 When the sink rejects (blob store failure), the reply is `5xx` and no job is sent (NFR-08).
- [ ] AC5 No module under `apps/api/src` imports `@spur/channels/testing`; a test or lint rule asserts it.

## Test plan
- Integration tests in `apps/api/test/` over the memory adapter set and the local server (`startLocalApi`), with a worker started on the same adapters for AC1.

## Out of scope
- The `inbound-http` Lambda in AWS (WP-602).
- Any change to the WP-405 handler in `packages/channels`.

## Size
About 250 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
