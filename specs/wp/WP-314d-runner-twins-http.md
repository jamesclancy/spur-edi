# WP-314d: Holdout runner twin drivers, part 3: `http-in` and `http-out`
Phase: P4 · Packages: tools/holdout-runner · Depends on: WP-314b, WP-405c, WP-408b
Requirements: section 17 "Digital twins" (FlatFile Inc "posts CSV orders to http-in, expects JSON confirmations by webhook"), holdout set B (G4); `specs/holdout-format.md` "Twin channels" (`http-in` and `http-out`: the API route and the partner-simulator endpoint); REQ-CH-008, REQ-CH-009, REQ-API-010, REQ-SEC-006; Q-052

## Goal
The holdout runner's local target drops files into `http-in` channels by posting them to the API's inbound route, authenticated as the partner would be, and reads what `http-out` channels sent from the partner simulator's capture area (WP-408b).

## Inputs
- WP-314b `TwinDriver` interface and local target; the runner's API base (`SPUR_HOLDOUT_API_URL`, whose origin serves `POST /inbound/{tenant}/{channel}`).
- WP-405 handler: API key header, HMAC headers `X-Spur-Timestamp` and `X-Spur-Signature` over `<timestamp>.<raw body>` (Q-052), `filename` query parameter, `202` with `{ artifactId }`.
- WP-405c: the local API hands `http-in` files to the engine.
- WP-408b capture area `/capture/<path>` and read-back API `/_captures`.
- `http-out` settings (`url`, `method`), `http-in` settings (`auth`), secrets from the manifest (`apiKey` or `hmacKey`).

## Deliverables
- `src/local/twins/http-in.ts`: `drop` posts the bytes to `<api origin>/inbound/<tenantId>/<channelId>?filename=<name>` with the channel's API key or a fresh HMAC signature from the manifest's secret, and fails the drop with `http-in drop on channel <code> answered <status>` for anything but `202`. No `list` (not an outbound type); no claim (the path is per tenant).
- `src/local/twins/http-out.ts`: requires the channel's `url` to lie under the simulator's capture prefix, else the setup fails with `channel <code>: url is not on the HTTP twin`; `list` reads the captures under the URL's path, oldest first, naming each file by the format's rule (query `filename`, else `Content-Disposition` file name, else the capture's position `1`, `2`, ...), body read back unchanged; `clean` deletes the captures under the path; claim key is the URL's path.
- Runner environment `SPUR_HOLDOUT_HTTP_TWIN_URL` (default `http://127.0.0.1:4980`, the compose simulator), validated at start.
- The naming rule is written into the runner README (the format's twin table in CR-037 section 6 states it for format 2; for format 1 it is this package's reading and is marked `SPEC-Q-336`).

## Acceptance criteria
- [ ] AC1 A synthetic scenario that drops a CSV file into an `http-in` channel with API key auth, and expects a JSON file on an `http-out` channel whose URL is under `/capture/`, passes against `pnpm dev` and the compose simulator (integration tag).
- [ ] AC2 The same with HMAC auth; a signature the runner computes is accepted within the 5-minute window (REQ-SEC-006, Q-052).
- [ ] AC3 A drop answered `401` (wrong secret in the manifest) fails the scenario with the drop symptom and the status, never the key.
- [ ] AC4 An `http-out` file posted twice fails "No unexpected files"; captures of another scenario's path are never read.
- [ ] AC5 No report line or log holds a secret, a signature, a header value or a body.

## Test plan
- Unit tests with an in-process API stub and an in-process capture server.
- Integration tests (integration tag) against the local API and the compose simulator.

## Out of scope
- `http` drop options (headers, idempotency keys, wrong-auth drops, expected status) and request checks (CR-037 section 8, WP-314i).
- Answer codes and delays of the HTTP twin (WP-408c).

## Size
About 600 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
