# WP-845: Search table, item codec and versioned upsert on DynamoDB
Phase: P8 · Packages: packages/search (table definition, keys, codec), packages/adapters-aws (DynamoDB search adapter: upsert; local bootstrap creates the table) · Depends on: none
Requirements: REQ-ARC-001, REQ-ARC-003, REQ-SEC-001, REQ-SRCH-001, REQ-SRCH-002, REQ-BLOB-003; section 7 search index (external versioning); ADR-014; spec owner decision of 2027-01-01 (search on DynamoDB)

## Goal
A `DynamoSearchIndex` adapter exists whose `upsert` writes the ADR-014 entry items, GSI attributes
and filename token items to a `spur-<env>-search` table, with the same versioning rule as today:
a stale or repeated document never overwrites a newer one. Its `query` and `aggregate` are not
built yet; WP-845b and WP-846 add them. The local bootstrap creates the table in `dynamodb-local`.
Nothing is wired to it yet (WP-847).

## Inputs
- ADR-014 (items, GSIs, shard counts, TTL).
- `packages/ports/src/search.ts` (frozen).
- `packages/search/src/to-doc.ts`, `filter.ts` (`filenameTokens`, `parseRef`, `isChunkFile`) and
  `cursor.ts`.
- `packages/tracking/src/table.ts`, for the pattern of a table written as data and shared by CDK
  and the local bootstrap.
- `packages/adapters-aws/src/local-stack.ts`, which bootstraps the tracking table today.
- `packages/ports/contract/search.ts`, for the contract suite.

## Deliverables
1. `packages/search/src/dynamo/table.ts`: `SEARCH_TABLE`, a table definition written as data.
   - PK and SK are strings.
   - It has the six GSIs of ADR-014, each with an INCLUDE projection of the attributes that rarely
     change.
   - TTL attribute `ttl`, no stream, on-demand billing.
   - Point-in-time recovery and table class are left to CDK config (WP-848).
2. `packages/search/src/dynamo/keys.ts`: the only builders of search-table keys and GSI keys.
   - Every key starts with `T#<tenantId>#`.
   - Shard functions reuse `stableHash` semantics (a local copy or an import from
     `@spur/tracking`, which is not frozen code).
   - It has a separator rule for ref sort keys. A ref holding the separator is escaped.
   - Month and day bucket functions work in UTC.
3. `packages/search/src/dynamo/codec.ts`: `toEntry(doc, options)` and `fromEntry(item)`.
   - The entry carries the whole `ArtifactIndexDoc`, `version`, lower-cased refs, filename tokens,
     the kind:direction part (`chunk` for Q-259 chunk files), status, stage, ackState, error code,
     the GSI key attributes and `ttl`.
   - `ttl` is `createdAt` plus retention days, default 400 (SPEC-Q-1242).
   - `fromEntry` validates with Zod, since items are external input.
   - Token items come from `tokenItems(doc)`.
4. `packages/adapters-aws/src/search-dynamodb.ts`: `DynamoSearchIndex` with `upsert`.
   - Group documents by artifact and keep the highest version.
   - Read the current entries with one strongly consistent `BatchGetItem`.
   - Write token items idempotently with `BatchWriteItem`, before the entries.
   - Write entries with `TransactWriteItems` in groups of up to `ENTRY_BATCH` (default 40). Each is
     an `Update` conditioned on `attribute_not_exists(PK) OR v = :readVersion`.
   - A document whose stored version is equal or newer is skipped as indexed.
   - A failed condition re-reads that artifact and retries, up to 3 times.
   - Retry `TransactionConflict` and throttling with jittered backoff.
   - Report the rest as a `SpurError` whose `details.failedIds` lists them. This is the shape
     `packages/search/src/indexer.ts` already reads.
   - `upsert([])` is a no-op.
   - Leave a hook, `counterUpdates(oldDoc, newDoc)`, that returns no items until WP-846 fills it.
5. The local bootstrap (`local-stack.ts`) creates the search table from `SEARCH_TABLE` beside the
   tracking table. The name comes from env `SPUR_SEARCH_TABLE`, default `spur-local-search`.
6. `query` and `aggregate` throw `SpurError('INTERNAL', 'not implemented')` until WP-845b and
   WP-846. They are not exported from the adapter set yet.

## Acceptance criteria
- [ ] AC1 Entries keep every `ArtifactIndexDoc` field through a round trip through
  `toEntry` and `fromEntry`: a property test over generated docs gives deep equality
  (section 7, REQ-ARC-003).
- [ ] AC2 Every key `keys.ts` builds, and every GSI key attribute `toEntry` writes, starts with
  `T#<tenantId>#`. A test walks every builder with two tenants and fails on any key without the
  prefix or with the other tenant's id (REQ-SEC-001, REQ-SRCH-002).
- [ ] AC3 Versioning matches the contract tests "version 3 then version 2 leaves version 3" and
  "upsert of no documents is a no-op", against DynamoDB Local (section 7).
- [ ] AC4 A repeated upsert of the same version changes nothing. It writes no entry, and the
  transaction is not sent (checked with a recording client).
- [ ] AC5 Two concurrent upserts of versions 4 and 5 of one artifact always leave version 5,
  over 50 runs against DynamoDB Local.
- [ ] AC6 A status change from `ok` to `error` adds the ByStatus attributes, and from `error` to
  `queued` moves them. `ok` removes them. A filename writes one token item per distinct token.
- [ ] AC7 Throttled or conflicting writes are retried. Persistent failure of some documents
  reports exactly their ids in `details.failedIds`, and the others are stored (unit test with a
  stubbed client).
- [ ] AC8 The GSI definitions, projections and TTL in `SEARCH_TABLE` match ADR-014's tables. A
  test compares them to a fixture, so CDK (WP-848) and the local bootstrap build the same table.
- [ ] AC9 `ttl` is `createdAt` plus the configured retention in epoch seconds, default 400 days
  (REQ-BLOB-003, SPEC-Q-1242).
- [ ] AC10 No AWS SDK import outside `packages/adapters-aws` (the existing import rule check
  passes, REQ-ARC-001).

## Test plan
- Unit tests in `packages/search/test/dynamo/` for keys, codec and token items.
- Integration tests in `packages/adapters-aws/test/search-dynamodb.int.test.ts` against
  `dynamodb-local`, as other adapters-aws integration tests do.
- Run only the upsert cases of the contract suite. WP-845b runs the query cases and WP-846 the
  rest.

## Out of scope
- `query`, the planner and cursors (WP-845b).
- Counters and `aggregate` (WP-846).
- Wiring the adapter into the API or indexer (WP-847).
- CDK (WP-848).
- Removing anything OpenSearch (WP-849).
- Any change to the port, `keys.ts` or the GraphQL schema.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
