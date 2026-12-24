# WP-408b: HTTP twin that captures any path and can be read back
Phase: P4 · Packages: tools/partner-simulator (src/service.ts, src/webhook.ts, new src/capture.ts, their tests), docker/README.md · Depends on: WP-408
Requirements: REQ-CH-009; section 11 row `http-out` (local twin "partner-simulator HTTP endpoint"); section 17 "Digital twins", holdout set B (G4); `specs/holdout-format.md` "Twin channels" (`http-out`: the partner-simulator endpoint)

## Goal
The partner simulator's HTTP endpoint can stand in for any partner's URL, not only the FlatFile Inc webhook paths fixed in the persona configs, and a test tool can read back what it received. Today `startSimulatorService` accepts `POST` on the persona webhook paths only, caps bodies at 1 MB, and offers no way to read the requests, so an `http-out` channel of a holdout scenario cannot point at it and the runner cannot check what was sent.

## Inputs
- `tools/partner-simulator/src/service.ts` (`startSimulatorService`, `MAX_BODY_BYTES`, routes `GET /health`, `POST /runs`, persona webhook paths) and `src/webhook.ts` (`WebhookInbox`).
- WP-405 `http-out` adapter: `POST` or `PUT`, configurable success codes, `Content-Type`, optional `filename` handling by templates.
- Section 4 file cap (50 MB).

## Deliverables
- A capture area under the path prefix `/capture/`: any `POST` or `PUT` to `/capture/<path>` (any depth, any query) is recorded and answered `200` with `{ "received": true, "id": "<capture id>" }`. Persona webhook paths keep working as before.
- `src/capture.ts`: a bounded capture store (by count and total bytes, oldest dropped first, both configurable by environment with safe defaults), each capture holding id, method, path, query, headers (names lower-cased), body bytes and receive time.
- Read-back API, under a control prefix that the capture area cannot shadow (for example `/_captures`):
  - `GET /_captures?prefix=<path prefix>&since=<ms>` lists captures (id, method, path, query, headers, size, time) for paths under the prefix, oldest first;
  - `GET /_captures/<id>/body` returns the body bytes unchanged;
  - `DELETE /_captures?prefix=<path prefix>` removes the captures under a prefix.
- Body limit for the capture area raised to the 50 MB file cap; larger bodies get `413` and are not recorded.
- `docker/README.md`: the capture prefix, the read-back API, and that captures hold whatever was sent (including `Authorization` headers) and live only in the simulator's memory.
- No new dependency (`node:http` only).

## Acceptance criteria
- [ ] AC1 A `PUT` and a `POST` to two different paths under `/capture/` are each answered `200`, listed by `GET /_captures` with the prefix of each, with method, path, query and header names, and their bodies read back byte for byte (REQ-CH-009 twin).
- [ ] AC2 `DELETE /_captures?prefix=/capture/a/` removes only captures under that prefix.
- [ ] AC3 A 20 MB body is captured whole; a body over 50 MB gets `413` and is not listed.
- [ ] AC4 The store drops the oldest captures once its count or byte bound is reached, and the service's memory stays within the configured bound in a test that sends past it.
- [ ] AC5 The existing persona tests pass unchanged: FlatFile Inc's webhook paths, `POST /runs` and `GET /health` behave as before.
- [ ] AC6 The simulator logs no body content and no header values.

## Test plan
- Unit tests for `capture.ts` and the service routes in `tools/partner-simulator/test/`, with an in-process server.

## Out of scope
- Configurable answers, delays and failures (WP-408c, blocked on CR-037).
- The runner's `http-out` twin driver (WP-314d).

## Size
About 400 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
