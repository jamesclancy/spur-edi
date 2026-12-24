# WP-405d: `http-out` token response cap, bounded token cache, and safe retries
Phase: P4 · Packages: packages/channels (`http-out/`) · Depends on: WP-405, WP-412
Requirements: REQ-CH-009, REQ-ENG-006, REQ-CON-006; review finding R-12

## Goal
Three small fixes in the `http-out` adapter. The token response is read with a size cap, as the delivery response already is. The token cache drops expired entries and has a fixed maximum size. A request is sent again within one send only when the error proves that the remote did not receive it, so a partner does not get the same POST twice after a connection reset. Depends on WP-412 because both change `http-out/adapter.ts`.

## Inputs
- `packages/channels/src/http-out/adapter.ts`: the token request reads `body.json()` with no cap; `readCapped` caps the delivery response; the token cache is a `Map` that never evicts; `RETRYABLE_CODES` includes `ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET` and `UND_ERR_CLOSED`, which can happen after the remote received the request.
- `settings.ts`: `maxRetries`, `retryDelaySeconds`. Retries within one send cover connection errors, 429 and 5xx.
- The `Clock` dep for expiry (REQ-CON-006).

## Deliverables
1. **Token response cap.** The token response body is read through `readCapped` with a cap of 64 KiB. A larger answer fails the token request with `CHANNEL_REJECTED` (the token endpoint answered with something that is not a token), and the body is not parsed.
2. **Token cache.** Expired entries are dropped when the cache is read or written. The cache holds at most 1,000 entries. When it is full, the entry that expires first is dropped. The key and the expiry margin do not change.
3. **Retries.** Within one send, a request is sent again only after an error that proves it was not sent: `ECONNREFUSED`, `EAI_AGAIN` and `UND_ERR_CONNECT_TIMEOUT`. A WP-412 destination refusal is never retried. `ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET` and `UND_ERR_CLOSED` end the send with `CHANNEL_UNREACHABLE` (reset); the deliver job's backoff (REQ-ENG-050..055) then decides, as for any failed send. 429 and 5xx answers keep their retry, because the remote answered. The token request, which has no side effect at the partner, may keep retrying resets.

## Acceptance criteria
- [ ] AC1 A token endpoint that answers 200 with a body over 64 KiB fails the send with `CHANNEL_REJECTED`, and the adapter reads no more than the cap plus one chunk (test with a streaming server) (R-12).
- [ ] AC2 With a fake clock, a token entry past its expiry is gone from the cache after the next read; filling the cache to 1,001 distinct keys keeps 1,000 and drops the one that expires first (R-12, REQ-CON-006).
- [ ] AC3 A delivery whose connection is reset after the server has read the whole request body is sent once: the test server counts one request, and the send fails with `CHANNEL_UNREACHABLE` (R-12, REQ-ENG-006). Written first: it fails on main, where the server counts up to `maxRetries + 1` requests.
- [ ] AC4 A delivery to a port with no listener (`ECONNREFUSED`) is still retried up to `maxRetries` times, and a 503 is still retried (REQ-CH-009).
- [ ] AC5 Every other existing `http-out` test passes unchanged (WP-405 minimum: REQ-CH-008, REQ-CH-009).

## Test plan
- Unit tests in `packages/channels/test/http-out.test.ts` with a local HTTP server that can stream a large body, reset the socket after reading the request, and count requests; a fake clock for the cache.

## Out of scope
- A channel setting that turns retries after a reset back on. The review offered it as an alternative. It is not needed for the fix, and adding a setting would be a new requirement.
- The destination policy (WP-412).

## Size
About 250 to 400 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
