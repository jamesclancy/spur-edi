# WP-846: Stats counters kept by upsert, and aggregate on DynamoDB
Phase: P8 · Packages: packages/search (counter contributions, bucket decomposition), packages/adapters-aws (DynamoSearchIndex counter writes and aggregate) · Depends on: WP-845
Requirements: REQ-API-011, REQ-SEC-001, REQ-SEC-015, REQ-SRCH-002, REQ-TRK-003 (sharding pattern), NFR-04; section 7 ("dashboard numbers"); CR-001, CR-033, CR-090; ADR-014; Q-1238, Q-1239 (open, provisional)

## Goal
Dashboard statistics come from counter items that `upsert` keeps in the same transaction as the
entry it writes, so they stay exact under stream retries, duplicate records and out-of-order
versions. `DynamoSearchIndex.aggregate` returns the full `StatsResult`:
- `byStatus`, `byDirection`, `total`, `byKindDirection` without chunks, `filesSent` and
  `ackOverdue` per bucket;
- `errorsByCode`;
- `byPartner` for `topPartners`;
- `partnerIds` scoping.

With this, the adapter passes the whole `SearchIndex` contract suite.

## Inputs
- WP-845: the upsert transaction and its `counterUpdates` hook.
- `packages/ports/src/search.ts` (`StatsSpec`, `StatsResult`).
- The OpenSearch stats semantics in `packages/search/src/query-builder.ts` (`buildStats`) and
  `response.ts`, which are the reference:
  - chunks count in status, direction and total, and in errors;
  - chunks are left out of kind:direction and partners;
  - `filesSent` is `file:out` at stage `sent`;
  - `ackOverdue` is `ackState = overdue`;
  - a partner is `fromPartnerId` for `in` and `toPartnerId` for `out`;
  - empty buckets are left out.
- The memory adapter's `aggregate`, and the contract's reference implementation in
  `packages/ports/contract/search.ts`.

## Deliverables
1. `packages/search/src/dynamo/contribution.ts`:
   - `contribution(doc)` maps counter attribute names to 0 or 1.
   - `delta(old, new)` returns the difference.
   - Both follow the reference semantics exactly.
   - The counter attribute names are fixed constants, one per status, direction, kind:direction,
     error code and the two flags, plus `n`.
2. Counter writes in `upsert`:
   - For each transaction group, sum the deltas per counter item: tenant counters at minute, hour
     and day buckets of `createdAt`, and pair counters for the doc's (from, to) pair.
   - Add them as `Update ... ADD` items to the same `TransactWriteItems`, and keep the whole
     transaction at 100 items or fewer by splitting groups.
   - Each group picks one random shard per counter family. On `TransactionConflict` it retries
     with another shard.
   - Write the pair registry item with a `Put` conditioned on `attribute_not_exists`, in the same
     transaction the first time a pair is seen by this group, then cache it in memory.
   - Skip zero deltas.
   - Counter items carry TTL `bucket + retention + 1 day`.
3. `packages/search/src/dynamo/buckets.ts`: `decompose(from, to, bucket)` returns, per output
   bucket, the list of (granularity, bucket start) counter reads:
   - whole days as `d`;
   - whole hours as `h`;
   - edge minutes as `m`.

   `from` and `to` are truncated down to the whole minute (SPEC-Q-1238).
4. `DynamoSearchIndex.aggregate`:
   - Query each counter partition, shard by granularity, with a `BETWEEN` on bucket starts, in
     parallel.
   - Sum the shards into buckets and drop empty buckets.
   - Build `errorsByCode` over the window.
   - With `partnerIds`, read the registry, pick the pairs whose from or to partner is in the
     scope, and sum those pair counters instead of the tenant counters.
   - With `topPartners`, rank partners from the pair counters over the window. Sort by `in + out`
     descending, then by partner id, and keep the top N, scoped by `partnerIds` when given
     (SPEC-Q-1239).
   - Validate the spec with `normalizeStatsSpec`, as today.

## Acceptance criteria
- [ ] AC1 The whole `describeSearchIndex` suite passes against DynamoDB Local, including every
  `aggregate` case: tenant isolation, CR-033 kind by direction without chunks, sent files and
  overdue acks, `topPartners` 1, 2 and 50 and 51 refused, and scoped aggregate (REQ-ARC-003,
  CR-001, CR-033, REQ-SEC-015).
- [ ] AC2 A property test runs random streams of versions per artifact (out of order, repeated,
  interleaved across artifacts, with changes to status, stage, ackState, error and partners set
  later). The counters then equal the memory adapter's `aggregate` on the final docs, for hour
  and day buckets and for random minute-aligned windows.
- [ ] AC3 Idempotency on stream retries: replaying the same batch 3 times, and replaying any
  prefix after a simulated crash between transactions, leaves every counter unchanged after the
  first complete run.
- [ ] AC4 Concurrency: 8 concurrent upsert loops over overlapping artifacts in the same minute
  leave exact counters against DynamoDB Local, with transaction conflicts retried and none
  reported as failures.
- [ ] AC5 Scoped stats count an artifact whose from and to partners are both in the scope once,
  not twice. Artifacts with no partner are never counted under a scope (REQ-SEC-015, Q-966).
- [ ] AC6 Reads stay within tenant keys: a test asserts every counter and registry key read
  starts with `T#<tenantId>#` (REQ-SEC-001, REQ-SRCH-002).
- [ ] AC7 Read cost:
  - a 24-hour hourly window reads at most `(24 + 2) × 8` tenant counter items plus edge
    minutes;
  - a 400-day daily window reads at most about 4,500 items.

  Both are checked by counting items in a recording client.
- [ ] AC8 Minute precision: a window from 10:00:30 counts artifacts from 10:00:00. This is
  documented at `decompose` with `SPEC-Q-1238`, and a unit test pins it.
- [ ] AC9 A transaction never exceeds 100 items or 4 MB: a test with 40 docs, each with a new
  pair and an error code, splits correctly.

## Test plan
- Unit tests for `contribution`, `delta` and `decompose`, with table-driven edge cases around
  day, hour and minute boundaries and DST-free UTC.
- Integration property and concurrency tests against `dynamodb-local`.

## Out of scope
- Athena for long windows (Q-1240).
- Sub-minute exactness (Q-1238).
- Any change to `StatsSpec` or the GraphQL `Stats` type.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
