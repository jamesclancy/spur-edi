# CR-095: `TrackingStore.incrementState`, an atomic conditional increment

Raised by: Builder (WP-801), from review round 2 of PR #407 · Date: 2026-12-28 · Status: approved
Frozen contracts: `packages/ports/src/tracking.ts`. No other frozen file changes (`packages/tracking/src/keys.ts` is reused as it is).
Blocks: WP-801 (rate limits), and through it the MCP server (WP-816 onward) and the sync API (WP-821).
Spec refs: REQ-API-014; REQ-ST-001 (state entries); Q-960 (fixed one-minute windows, fail open); section 7 (state entry item `T#<t>#ST#<namespace>` / `<key>`); CR-042 open point 7 (`sys.` namespaces)

## Problem
REQ-API-014 counts requests per principal in a fixed one-minute window. Q-960 places that count in a
state entry. The `TrackingStore` port offers only `getState` and a conditional `putState`, so each
request must read the count and then write `count + 1` on the version it read.

Under a burst, almost every request reads the same count, and all but one write fails with CONFLICT.
Two outcomes follow, and neither meets AC3:
- **Refuse the losers.** Requests far below the limit are refused (review round 1: 100 parallel
  requests against a limit of 100,000 had 50 refused).
- **Serve the losers and count them later.** A burst that starts below the limit is almost all
  served. The late counts then fight over the same item and are mostly lost (review round 2, on
  DynamoDB Local: 300 parallel requests at a limit of 100 were all served in about 2 s, and the
  window ended at 73).

Retries and jitter only move the problem around. A read followed by a conditional write cannot count
concurrent requests exactly in bounded time. DynamoDB and an in-process map can both increment in
place atomically; the port just doesn't expose it.

## Proposed changes

### `packages/ports/src/tracking.ts`
Add one result type and one method to `TrackingStore`, beside the other state entry methods:

```ts
/** The answer of `incrementState`. */
export type StateIncrement =
  | { incremented: true; value: number }
  /** `value + by` would have passed `max`; nothing was written. */
  | { incremented: false };

export interface TrackingStore {
  // ...existing methods unchanged...

  /**
   * Adds `by` to the numeric state entry `<namespace>` / `<key>` of the tenant atomically, in one
   * round trip, with no read first. A missing entry counts as 0. With `max`, nothing is written
   * when the new value would be greater than `max`, and the answer is `{ incremented: false }`.
   * Every increment sets the entry's expiry to now + `ttlSeconds` (Clock port). The entry's
   * `version` goes up by 1 on each increment. `getState` returns such an entry with `value` the
   * number. CONFLICT when the entry holds a JSON value written by `putState`.
   */
  incrementState(
    tenantId: string,
    namespace: string,
    key: string,
    options: { by: number; max?: number; ttlSeconds: number },
  ): Promise<StateIncrement>;
}
```

### Semantics
- **One round trip, no read.** Adapters must not read before they write. A refusal is an answer,
  not an error.
- **Inputs (checked with Zod, CONFIG_INVALID otherwise):**
  - `by`: a positive safe integer.
  - `max`: an integer, 0 or more.
  - `ttlSeconds`: a positive integer, at most 366 days.
  - `namespace` and `key`: as for `putState`.
  - The value is a non-negative integer no larger than `Number.MAX_SAFE_INTEGER`. An increment past
    that is CONFIG_INVALID.
- **Tenant scoping:** the item is `keys.stateEntry(tenantId, namespace, key)`, so one tenant never
  touches another tenant's entries. This is the same rule as every other state entry method.
- **Errors:**
  - A store failure (unavailable, timeout, throttling) rejects as the adapter rejects for every
    other method: SpurError INTERNAL, without the store's message in any log.
  - A transient write conflict, such as a transaction in progress on the item, is retried inside the
    adapter, as `retryConflicts` does today.
  - A pure increment race never surfaces as CONFLICT, because the increment is atomic.
- **Mixing with `putState`:**
  - `incrementState` on an entry whose value `putState` wrote is CONFLICT, and the entry stays as
    it is.
  - `putState` over a counter entry replaces it whole, as `putState` replaces any entry.
  - `deleteState` removes either kind.
- **TTL:** every increment sets the expiry to now + `ttlSeconds`, so the expiry slides with the
  last write. For keys that carry their own window (rate limits), this keeps an entry for at most
  `ttlSeconds` after its last increment. As for every state entry, `getState` may still return an
  entry past `expiresAt` until DynamoDB TTL removes it.
- **Scripts:** mapping scripts get no new capability. `ctx.state` and `StateWrite` are unchanged.

### Not frozen: implementations
- **`packages/tracking` (store over `ItemTable`):** `ItemTable.update` already has an atomic `add`
  and conditions, so DynamoDB and memory share one implementation. The counter is a numeric
  attribute `n` on the existing state entry item; `value` stays absent. The call is:
  `update(key, { add: { n: by, version: 1 }, set: { type, tenantId, namespace, key, expiresAt, ttl } }, condition)`,
  where the condition is `attribute_not_exists(value) AND (attribute_not_exists(n) OR n <= max - by)`.
  The `max` clause is left out when `max` is absent, and the call is refused outright when
  `max - by < 0`. A condition failure is then told apart in one more step: refusal if
  `attribute_not_exists(value)`, otherwise CONFLICT. The codec's `decodeStateEntry` maps `n` to
  `value` when `value` is absent. An entry past its TTL that DynamoDB has not removed yet fails the
  update's liveness condition. It is then started afresh with a conditional put (`#absent`), so the
  first increment after an expiry costs a read and a put.
- **DynamoDB (`packages/adapters-aws`):** `UpdateItem` with `ADD n :by, version :one`, `SET` of the
  TTL attributes, and the condition above. `ConditionalCheckFailedException` becomes the refusal (or
  CONFLICT, as above).
- **Memory (`packages/adapters-local`):** `MemoryItemTable.update` already applies a condition and an
  `add` within one synchronous step, so no other call can interleave between check and write.

### Port contract suite (`packages/ports/contract/tracking.ts`)
New cases, run against the memory store and against DynamoDB Local:
1. The first increment on a missing entry answers `{ incremented: true, value: by }`, and `getState`
   then returns the number, `version` 1 and an `expiresAt` of now + `ttlSeconds`.
2. Increments add up (1, then 2, then 5 gives 8), and the TTL slides to the last increment.
3. With `max`, an increment that would pass it answers `{ incremented: false }` and writes nothing:
   the value, version and expiry are unchanged.
4. An increment that lands exactly on `max` is accepted.
5. **Concurrency:** N parallel increments of 1 with `max` M give exactly `min(N, M)` answers with
   `incremented: true`. The final value is `min(N, M)`, and no call rejects. Examples: N = 50 and
   M = 20; N = 50 and M = 100.
6. Each successful answer's `value` is distinct, and together they are exactly 1..min(N, M).
7. `incrementState` on an entry `putState` wrote is CONFLICT and leaves it unchanged. `putState`
   with `expectVersion` set to the counter entry's version replaces it.
8. Tenant isolation: increments on tenant A's entry never change tenant B's entry with the same
   namespace and key.
9. Invalid inputs are CONFIG_INVALID: `by` 0, negative or fractional; `max` negative; `ttlSeconds` 0;
   an empty or `#`-containing namespace.

## How WP-801 uses it
- **One call per request:** `incrementState(tenant, 'sys.ratelimit', '<kind>:<id>:<yyyymmddhhmm>',
  { by: 1, max: limit, ttlSeconds: 120 })`.
- **Answers:**
  - `incremented: true` serves the request.
  - `incremented: false` answers RATE_LIMITED with `retryAfterSeconds` = seconds to the next window.
- **Removed from the limiter:** retries, jitter, late counts, the retry slack and the
  `rate limit contention` path. The count is exact, and AC3 holds with no slack: N parallel
  requests with R left in the window admit exactly `min(N, R)`.
- **Fail open (Q-960)** only when the store fails, times out (1 s per call), or is throttled. The
  request is served, with the log line `rate limiter unavailable` (error code only) and the metric
  `RateLimiterUnavailable`. The whole-check deadline is then the single call's timeout.
- **Cost:** one write (1 WCU) per request and no read. Today it is one strongly consistent read plus
  one write, and more on conflict.

## Options
- **A. An atomic conditional increment on the port (this CR).** Exact counts, one round trip, no
  read. It adds one method to a frozen port, and every adapter in the repo implements it in the
  same WP.
- **B. Sharded counters on the existing methods.** Each request writes one of K shard entries,
  chosen at random, with read-then-conditional-write. The limit check reads all K shards, so it
  costs K + 1 calls per request. It is still approximate: shards race, and their sum is read
  without a transaction. It cuts contention by about K but does not remove it, and it needs no
  frozen change.
- **C. Accept the overshoot.** Keep read-then-write with slack and late counts, and document that a
  burst can pass the limit by roughly its own size (measured: 300 served at a limit of 100). AC3
  and REQ-API-014 would have to be weakened, and the MCP server and sync API (WP-816, WP-821) would
  rest on a limit that a single parallel client can exceed.

## Recommendation
Option A. The store has the operation natively. The `ItemTable` seam has `add` with conditions
already, so the change is small, exact and cheaper than today's read-then-write.

## Frozen contracts
`packages/ports/src/tracking.ts` only: the `StateIncrement` type and the `incrementState` method.
`packages/tracking/src/keys.ts` is unchanged, because the item uses the existing `stateEntry` key.

## Compatibility
- Adding a method to an interface breaks implementers outside the repo. There are none, and the
  only implementation is `createTrackingStore` in `packages/tracking`, which serves both adapters.
- Test fakes that implement `TrackingStore` in full gain a stub. Fakes that take
  `Pick<TrackingStore, ...>` are unaffected.
- Existing state entries, `putState` and scripts are unaffected. No data migration is needed.

## Open points for the spec owner
1. **TTL on each increment.** Suggested: sliding, set on every increment, because `ItemTable.update`
   has no `if_not_exists`. The alternative, a fixed expiry set on the first increment only, needs
   `SET ttl = if_not_exists(ttl, :t)` added to the `Update` seam.
2. **Value on refusal.** Suggested: the refusal carries no value, which keeps one round trip on every
   adapter. DynamoDB could return the old item with `ReturnValuesOnConditionCheckFailure`, but
   WP-801 does not need it.
3. **Where it is built.** Suggested: the port, the tracking store, its codec and the contract cases
   go in a new commit on PR #407 (WP-801), whose package list grows by `packages/ports` (one method),
   `packages/tracking`, and the contract suite. Alternatively, a small WP-801a lands first and
   PR #407 merges it and moves its limiter onto it.

## Decision
Approved by the spec owner on 2026-12-28, as written: option A, with the suggested open
points. The TTL slides on each increment, and a refusal carries no value. It is built in PR #407
(WP-801), which adds `packages/ports` (this method only) and `packages/tracking` to WP-801's
package list.
