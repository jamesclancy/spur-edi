# WP-845b: Search query planner, paging and partner scope on DynamoDB
Phase: P8 · Packages: packages/search (planner, read budget, shared predicate), packages/adapters-aws (DynamoSearchIndex.query) · Depends on: WP-845
Requirements: REQ-API-002, REQ-API-011, REQ-SEC-001, REQ-SEC-015, REQ-SRCH-002, REQ-WEB-005, REQ-WEB-010, NFR-04; section 7 search index; ADR-014; Q-026, Q-259, Q-966; Q-1235, Q-1236, Q-1237 (open, provisional)

## Goal
`DynamoSearchIndex.query` serves every `ArtifactFilter` combination the port allows, newest first
with ties broken by id, using the access paths of ADR-014. It passes every `query` case of the
`SearchIndex` contract suite against DynamoDB Local, including partner scope, chunk exclusion,
refs, filenames and paging across months.

## Inputs
- WP-845: table, keys, codec.
- `packages/search/src/filter.ts`: normalization, `refMatches`, `inPartnerIds`, `isChunkFile`.
- `packages/search/src/cursor.ts`: cursor format `[createdAtMs, id]`, kept unchanged.
- `packages/adapters-local/src/search-memory.ts`: the memory adapter's matching. Move the
  predicate into `packages/search` as `matchesFilter(filter, doc)`, so both adapters use one
  predicate.
- Callers to keep working:
  - `apps/api/src/sources/monitoring.ts`;
  - `apps/web/src/lib/artifact-filter.ts`, `monitoring-queries.ts`, `trace-query.ts`, `go-live.ts`;
  - `tools/load-generator/src/commands.ts`;
  - `tools/holdout-runner/src/local/worker.ts`.

## Deliverables
1. `packages/search/src/dynamo/plan.ts`: `planQuery(tenantId, normalizedFilter)`. It returns one
   access path: index name, list of partition keys, key condition bounds, and the filter
   expression on projected attributes. It chooses in this order:
   1. businessRef or controlRef:
      - exact: one shard per month;
      - prefix: every shard per month, matches collected and sorted by `[createdAt, id]`
        descending, capped by the read budget (SPEC-Q-1237).
   2. filename: the token path, on the longest token. The other tokens are checked on the entry.
   3. ByStatus, when `status` is non-empty and every status is queued, processing, error or
      discarded.
   4. `partnerId`: ByFromPartner and ByToPartner, merged, with duplicates removed by id.
   5. `partnerIds` with at most `SCOPE_KEY_PATH_MAX` (20) partners and no better path: the
      union of both partner GSIs for each partner. With more, the scope is a filter: in the
      `FilterExpression` while it fits the expression size limits, and otherwise in the
      predicate of the read loop (SPEC-Q-1236).
   6. ByTime, over the kind:direction parts that `kind`, `direction` and `includeChunks` allow.
2. `packages/search/src/dynamo/merge.ts`: a k-way merge of partitions, newest first. It walks
   months from `to` back to `from` lazily, and keeps one query stream per partition with
   `Limit = first + 1`.
3. `DynamoSearchIndex.query`:
   - Run the plan.
   - `BatchGetItem` the candidate entries in chunks of 100, eventually consistent.
   - Apply `matchesFilter`, including partner scope (empty scope matches nothing) and the
     mutable fields.
   - Stop at `first + 1` matches (`hasNextPage`) or when the read budget is spent.
   - Return `endCursor` as the last item's sort key, and set it even on the last page, as the
     contract expects.
   - Return no `totalCount`.
   - Reject invalid cursors and filters with `FIELD_INVALID`, as today (SPEC-Q-026).
4. The read budget (SPEC-Q-1235):
   - `READ_BUDGET` holds `maxRequests` (default 60 DynamoDB calls), `maxItemsExamined` (default
     5,000) and `maxMillis` (default 1,500).
   - When it runs out with fewer than `first` matches, return the matches found, `hasNextPage:
     true` and an `endCursor` at the last position examined.
   - Every examined candidate has a sort key, so the cursor is the `[createdAtMs, id]` of the last
     candidate examined, in the merged order. The format stays the same and the cursor stays
     stateless.
   - Emit the metric `SearchReadBudgetExhausted` through the adapter's metrics hook, and log the
     path name only. Never log filter values, which can hold business references.
5. The memory adapter uses `matchesFilter` from `packages/search` and behaves the same.

## Acceptance criteria
- [ ] AC1 Every `query` case of `describeSearchIndex` passes against DynamoDB Local: filters,
  combined filters, empty arrays, paging across two months, past-the-end page, refs and filename
  tokens, `partnerIds` with totals left out, chunk exclusion, invalid input (REQ-ARC-003,
  REQ-API-011).
- [ ] AC2 A property test generates about 300 docs over 3 months for two tenants, and random
  filters drawn from every `ArtifactFilter` field. The DynamoDB adapter's full paged result
  (`first` from 1 to 7) equals the memory adapter's, in order, for each filter, as long as the
  budget is not hit (REQ-API-011).
- [ ] AC3 The planner picks the path in the deliverable 1 order. A table-driven unit test covers
  every branch, including a scope of 20 against 21 partners, mixed sparse and non-sparse
  statuses, and `includeChunks`.
- [ ] AC4 Tenant isolation: a test walks every path kind with tenant A's filter and asserts that
  every key condition, partition key and BatchGet key starts with `T#<A>#`. Tenant B's matching
  docs never appear (REQ-SEC-001, REQ-SRCH-002).
- [ ] AC5 Partner scope:
  - a scoped query never returns an artifact outside the scope, or one with no partner, for
    scopes of 1, 20, 21 and 500 partners;
  - page sizes stay at most `first`;
  - the cross-scope tests of `apps/api/test/cross-scope*.ts` pass with the DynamoDB adapter
    (REQ-SEC-015, Q-966).
- [ ] AC6 Prefix refs (`po-*`) return matches newest first across different refs. Exact refs
  read one shard per month: a test counts the queries.
- [ ] AC7 Read budget:
  - a filter matching nothing over 14 months stops within `maxRequests`;
  - it returns `items: []`, `hasNextPage: true` and a cursor;
  - following the cursors visits the rest without repeating an item;
  - the metric is emitted;
  - no filter value is logged (SPEC-Q-1235).
- [ ] AC8 The screens' own filters fit in budget at 1,000 docs: Inbound `file:in`, Outbound
  `file:out` with `stage: [SENT]` or `ackState: [OVERDUE]`, Documents, Errors `status: [ERROR]`,
  the palette refs and filename over 400 days, and go-live's three filters. Each returns its first
  page in at most 10 DynamoDB calls.
- [ ] AC9 The memory adapter's contract suite still passes with the shared `matchesFilter`.

## Test plan
- Unit tests for the planner, merge and budget, with a fake query client.
- Integration tests against `dynamodb-local` for the contract suite and the property test.
- The API's cross-scope tests run with the DynamoDB adapter through the integration config.

## Out of scope
- `aggregate` and counters (WP-846).
- Wiring (WP-847).
- Any port, GraphQL or console change. A console "load more" hint for short pages waits for
  Q-1235.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
