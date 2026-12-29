# WP-801: Rate limits per API key and per user
Phase: P8 · Packages: apps/api (wiring, REST answers), packages/graphql (limiter plugin, `RATE_LIMITED` extension), packages/domain (limit settings schema), packages/ports (`incrementState`, CR-095), packages/tracking (its implementation, CR-095) · Depends on: WP-501, WP-513, WP-517, WP-604b, WP-010
Requirements: REQ-API-014, REQ-API-004, REQ-SEC-006, REQ-MCP-009; Q-960; P8 backlog entries 5 and 8 ("Rate limits")

## Goal
Every API request is counted per API key, or per user and tenant, in fixed one-minute windows, and a
caller over the limit gets `RATE_LIMITED` (GraphQL) or `429` (REST) with a retry time. This is the
limit the MCP server (WP-816 onward) and the synchronous API (WP-821) rely on, so it lands first.

## Inputs
- Q-960 as answered; `packages/graphql/src/errors.ts` (`RATE_LIMITED` exists); the `TrackingStore`
  state entry methods (`getState`, `putState` with `expectVersion`, TTL).
- CR-042 open point 7: scripts cannot write `sys.` namespaces, so `sys.ratelimit` is safe.

## Deliverables
1. A limiter in `packages/graphql` (or `apps/api` if it needs the tracking store directly): window key
   `sys.ratelimit` / `<principal kind>:<id>:<yyyymmddhhmm>` for GraphQL requests and
   `sync:<principal kind>:<id>:<yyyymmddhhmm>` for synchronous REST calls (REQ-API-015), so the two
   limits count apart; principal kind `api-key` or `user`, in the caller's tenant partition (the nil
   UUID for a user with no tenant yet); conditional increment with bounded retries, two-minute TTL.
   As built (#407), `apps/api/src/rate-limit.ts` counts with one atomic `incrementState` (CR-095).
2. Hooked into the Yoga request path after authentication (unauthenticated requests stay under WAF
   limits) and into the REST entry points that WP-821 adds through one exported function.
3. Settings: `SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE` (default 600) and `SPUR_RATE_LIMIT_SYNC_PER_MINUTE`
   (default 60), parsed with Zod at start.
4. Metric `RateLimited` (EMF) with the principal kind, never the key id or user id as a dimension.

## Acceptance criteria
- [ ] AC1 The 601st GraphQL request in one minute by one API key answers a GraphQL error with
  `extensions.code = RATE_LIMITED` and an integer `extensions.retryAfterSeconds` between 1 and 60;
  the next window accepts again (REQ-API-014, REQ-API-004).
- [ ] AC2 Two keys of one tenant, and one user in two tenants, are counted separately.
- [ ] AC3 Concurrent requests (50 in parallel at the limit edge) never let more than the limit through
  in one window by more than the documented retry slack, and never fail with CONFLICT.
- [ ] AC4 When the tracking store fails, the request is served, and a structured log line and the
  metric `RateLimiterUnavailable` record it (fail open, Q-960).
- [ ] AC5 No state entry, log line or metric holds request content, a key secret or an email.
- [ ] AC6 The limiter uses the runtime's own tracking store: the memory store under runtime `memory`
  (unit tests), DynamoDB Local under `local` (the local stack) and DynamoDB under `aws`, so the local
  stack runs the same conditional increment as a deployment.

## Test plan
Unit tests with the memory tracking store and the test clock; one integration test against DynamoDB
Local for the conditional increment; API harness tests for the error shape.

## Out of scope
Limits on unauthenticated requests (WAF, Q-694); per-session MCP limits (WP-819); the REST endpoints
themselves (WP-821).

## Frozen contracts
None. The state entry item and `TrackingStore` methods exist.

## Size
About 600 to 800 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
