# WP-405: `http-in` and `http-out` channels
Phase: P4 · Packages: packages/channels · Depends on: WP-401, WP-012
Requirements: REQ-CH-001, REQ-CH-004, REQ-CH-005, REQ-CH-008, REQ-CH-009, REQ-SEC-006, REQ-API-010 (handler only), REQ-ENG-006, REQ-CON-003; section 11 rows `http-in`, `http-out`

## Goal
`http-in` is a framework-neutral Fetch API handler for `POST /inbound/{tenant}/{channel}`: it authenticates the caller with an API key or an HMAC signature, honours `Idempotency-Key`, stores the raw body through the `ReceiveSink`, and only then replies `202 Accepted` with the artifact id. `http-out` posts or puts a file to a partner URL with undici, with basic, bearer or OAuth2 client-credentials auth, configurable success codes, timeout and retries, and can store the response body as an inbound artifact for synchronous acknowledgements.

## Inputs
- Section 11 (`http-in`, `http-out` rows, REQ-CH-008, REQ-CH-009); section 13 REQ-API-010; section 15 REQ-SEC-006; section 4 inbound edge (API server route locally, `inbound-http` Lambda in AWS).
- WP-401: adapter interfaces, registry, secrets, error mapping, `ReceiveSink`, contract suites, `toChannelError`.
- `packages/ports`: `ConfigSnapshots` and the WP-012 loader (channel lookup by tenant and id), `TrackingStore.getArtifact` (idempotency lookup), `Clock`; `packages/domain` ids (UUIDv5).
- ADR-011: `undici` is an approved dependency.
- Q-051 (sink), Q-052 (answered: mounting, HMAC scheme with timestamp and 5-minute replay window, Idempotency-Key).

## Deliverables
- `packages/channels/src/http-in/settings.ts`: `auth` (`apiKey` or `hmac`; `mtls` accepted as an additional requirement whose client identity the edge passes in, see out of scope), allowed content types, maximum body size (default the 50 MB file cap, section 4). Secret fields: `apiKey` or `hmacKey`, read through the channel's `secret_ref`.
- `packages/channels/src/http-in/handler.ts`: `createHttpInHandler(deps)` returning `(request: Request) => Promise<Response>`. It resolves tenant and channel from the path against the config snapshot (an inactive, unknown or wrong-direction channel gives `404`), authenticates (API key compared in constant time; HMAC per Q-052, below), enforces size and content type, calls `sink.receive` with the raw body as an `IncomingFile` (name from a `filename` query parameter or `Content-Disposition`, else the artifact id), and returns `202` with `{ artifactId }` only after the sink resolves. Errors: `401` unauthenticated, `413` too large, `415` content type, `409` `CONFLICT` for a reused `Idempotency-Key` with a different body, `5xx` when the sink fails (nothing acknowledged). The body is never logged.
- HMAC (Q-052): the sender puts the Unix time in seconds in `X-Spur-Timestamp` and `sha256=<hex>` in `X-Spur-Signature`, where the hex is HMAC-SHA256, keyed by `hmacKey`, over the string `<timestamp>.<raw body>`. The handler recomputes it over the raw body bytes as received, compares in constant time, and rejects a missing or malformed header, a wrong signature, or a timestamp more than 5 minutes (300 seconds) from the `Clock` port's time in either direction with `401` and error code `CHANNEL_AUTH`, before the sink is called.
- Idempotency (Q-052): with `Idempotency-Key`, the artifact id is UUIDv5 of channel id and key; an existing artifact with the same SHA-256 returns `202` with the same id and stores nothing.
- `packages/channels/src/http-in/local-server.ts` (test helper): serves the handler with `node:http` for integration tests and for WP-408.
- `packages/channels/src/http-out/settings.ts`: `url`, `method` (`POST` or `PUT`), extra headers (non-secret), `contentType`, `successCodes` (default 200 to 299), `timeoutSeconds`, `maxRetries` and retry delay for connection errors, `429` and `5xx` within one send, `auth` (`none`, `basic`, `bearer`, `oauth2ClientCredentials` with token URL and scopes), `storeResponse` (boolean) and the inbound channel to attribute stored responses to. Secret fields per auth kind: `username`/`password`, `token`, `clientId`/`clientSecret`.
- `packages/channels/src/http-out/adapter.ts`: `send` streams the file body with undici; OAuth2 tokens are fetched with client credentials and cached until shortly before expiry by the `Clock` port; a `401` with a cached token refetches the token once. Status mapping: success codes give a receipt; `401` and `403` give `CHANNEL_AUTH`; other `4xx` give `CHANNEL_REJECTED` with status and a truncated, safe response summary in `details` (no body content when the body may hold payload data); `5xx` after retries, timeouts and connection errors give `CHANNEL_UNREACHABLE`. With `storeResponse`, the response body goes to the sink as an inbound file and its artifact id is put on the receipt. `test` sends a `HEAD` or `OPTIONS` probe or fetches a token, as configured.
- Registration of `http-in` (in) and `http-out` (out) in the channel registry.

## Acceptance criteria
- [ ] AC1 `http-in` stores before replying: a sink that has not yet resolved holds the response; when the sink resolves, the reply is `202` with the sink's artifact id; when the sink rejects, the reply is `5xx` and no `202` is sent (REQ-CH-008, NFR-08).
- [ ] AC2 API key auth: a correct key gives `202`; a missing or wrong key gives `401` and the sink is not called (REQ-CH-008, REQ-SEC-006).
- [ ] AC3 HMAC auth: a correct `sha256=<hex>` signature over `<timestamp>.<raw body>` with a current `X-Spur-Timestamp` gives `202`; a body changed by one byte, a changed timestamp, a wrong key, or a missing `X-Spur-Timestamp` or `X-Spur-Signature` gives `401` with `CHANNEL_AUTH` and the sink is not called (REQ-CH-008, REQ-SEC-006, Q-052).
- [ ] AC3a HMAC replay window, with the test clock: a correctly signed request with a timestamp 299 seconds in the past or future gives `202`; one with a timestamp 301 seconds in the past or future gives `401` with `CHANNEL_AUTH` and the sink is not called; replaying a captured signed request after the window has passed gives `401` (REQ-SEC-006, Q-052).
- [ ] AC4 `Idempotency-Key`: a repeat with the same key and body returns `202` with the same artifact id and the sink stores once; the same key with a different body returns `409` (REQ-CH-008).
- [ ] AC5 Unknown tenant, unknown or inactive channel, or an outbound channel id in the path gives `404`; a body over the maximum gives `413` (REQ-CH-008, REQ-CON-003).
- [ ] AC6 `http-out` against a local test server: basic and bearer auth send the expected `Authorization` header; OAuth2 client credentials fetch a token once, reuse it until expiry by the test clock, then refetch (REQ-CH-009).
- [ ] AC7 `http-out` status mapping: configured success codes succeed (including a non-default one such as `202` only); `401` gives `CHANNEL_AUTH`; `400` gives `CHANNEL_REJECTED`; `503` retried `maxRetries` times then `CHANNEL_UNREACHABLE`; a response slower than `timeoutSeconds` gives `CHANNEL_UNREACHABLE` (REQ-CH-009, REQ-CH-005).
- [ ] AC8 `http-out` with `storeResponse` stores the response body through the sink and returns its artifact id on the receipt (REQ-CH-009).
- [ ] AC9 `http-out` passes `describeOutboundChannel` (rename checks skipped: the adapter declares `supportsRename: false`).
- [ ] AC10 Captured logs and errors from AC2, AC3, AC6 and AC7 contain no secret, token, key or body content (REQ-CH-004, REQ-CON-008).

## Test plan
- Unit tests for settings, HMAC verification (signature string, constant-time compare, window edges at 300 seconds with a test clock), idempotency id derivation, status mapping and token caching with a test clock.
- Integration tests with `node:http` servers inside the test process: the http-in handler via `local-server.ts`, and a fake partner endpoint and token endpoint for http-out.
- Test names carry ids, for example `REQ-CH-008 http-in replies 202 only after store`.

## Out of scope
- Mounting the route on the API server and the `inbound-http` Lambda wrapper: WP-501 (P5) mounts the handler on the local API server (REQ-API-010) and WP-602 wraps it for the `inbound-http` Lambda (Q-052).
- mTLS termination, custom domains and WAF rate limits (REQ-SEC-006 edge parts, WP-603); the handler only checks a verified client identity passed in by the edge.
- The FlatFile persona and its webhook (WP-408).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
