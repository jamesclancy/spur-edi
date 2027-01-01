# ADR-014: Search on DynamoDB

Status: Proposed. The spec owner chose the direction on 2027-01-01 ("I think dynamo makes the most sense for search if possible"). Accept once Q-1235 to Q-1243 are decided.
Date: 2027-01-01
Deciders: spec owner
Spec refs: ADR-003, ADR-005 (the section 20 search engine decision); section 4 (components, ports, AWS and local topology); section 7 (search index, REQ-TRK-001, REQ-TRK-002, REQ-TRK-005, REQ-SRCH-001, REQ-SRCH-002, REQ-BLOB-003); section 13 (REQ-API-002, REQ-API-011); section 14 (REQ-WEB-005, REQ-WEB-006, REQ-WEB-010, screens table); section 15 (REQ-SEC-001, REQ-SEC-015); section 16 (NFR-04, NFR-05, NFR-10, NFR-12); CR-001, CR-031, CR-033, CR-035, CR-090, CR-131; Q-026, Q-259, Q-966

## Context

- ADR-005 chose an Amazon OpenSearch Service managed domain. It runs all the time whether or not
  anyone uses it. The configured domains cost about **$722 a month in prod, $209 in staging and $111
  in test** (spec owner's figures). Section 2's goal is that nothing runs all the time except the
  database and NAT. ADR-005 already flagged the domain as an always-on cost.
- The spec owner wants search to cost per use. Aurora PostgreSQL must not be used for search.
- The `SearchIndex` port (`packages/ports/src/search.ts`, frozen) is the contract. It has three methods:
  - `upsert(docs)`: versioned. A stale version never overwrites a newer one.
  - `query(tenantId, filter, page)`: returns `Page` with `items`, `endCursor`, `hasNextPage` and an
    optional `totalCount`.
  - `aggregate(tenantId, spec)`: returns `StatsResult`, with buckets by status, direction and
    kind:direction, `filesSent`, `ackOverdue`, `errorsByCode` and optional `byPartner`.
- The filter can combine kind, direction, stage[], status[], partnerId, routeId, channelId,
  messageType, businessRef and controlRef (exact or `*` prefix, case-insensitive, Q-026), filename
  tokens, test, ackState[], `from`/`to`, `includeChunks`, and `partnerIds` (a scope of up to 500).
  Results come newest first with ties broken by id. Pages hold at most `first` items; the contract
  suite (`packages/ports/contract/search.ts`) allows fewer.
- How the code uses it (main at `e7abbc9`):
  - The API (`apps/api/src/sources/monitoring.ts`) calls `query` with `includeChunks: false` and
    calls `aggregate` without `topPartners`.
  - GraphQL exposes no `totalCount` for artifacts and no `byPartner`.
  - Console screens put a fixed kind and direction on every list: Inbound is `file:in`, Outbound
    is `file:out`, Documents is `document`. Errors uses `status: [ERROR]`.
  - The command palette and the Trace landing page search refs and filenames over 400 days,
    `first` 5 or 20.
  - Go-live uses `partnerId` plus kind, direction, status and `first: 1`.
  - The dashboard reads `stats` over windows of 24 hours to 400 days. Its windows end "now", so
    they are not aligned to hour boundaries.
- Today's indexer takes the tracking table's stream, keeps the newest version per artifact and
  calls `upsert` (`packages/search/src/indexer.ts`). The local in-process indexer calls the same
  function.
- `packages/tracking/src/keys.ts` is frozen. None of its five GSIs serves a tenant's artifact
  list: GSI1 matches acks by exact partner and control ref, and GSI2, GSI3 and GSI5 are system
  sweeps.

## Decision

Put the search index in a **second DynamoDB table, `spur-<env>-search`**, behind the unchanged
`SearchIndex` port.

- The same stream-fed indexer writes it.
- Its keys are built only in `packages/search`, which REQ-SEC-001 already allows.
- Dashboard numbers come from **counter items that `upsert` keeps in the same transaction as the
  document write**.
- No OpenSearch remains in any environment, locally or in CI.
- Athena over the existing Iceberg tables stays the tool for long-range reports. It is not a
  fallback inside the port (Q-1240).

### Items (built only in `packages/search`)

| Item | PK | SK | Notes |
| --- | --- | --- | --- |
| Entry (one per artifact) | `T#<t>#A#<artifactId>` | `E` | The whole `ArtifactIndexDoc`, its `version`, and derived attributes. The derived attributes are lower-cased refs, filename tokens, kind:direction part (`file:in`, `file:out`, `document:in`, `document:out`, `chunk`), status, stage, ackState, error code, and the GSI key attributes. |
| Filename token | `T#<t>#FN#<token>#<yyyymm>` | `<createdAt>#<id>` | One per distinct filename token, for artifacts with a filename. Written idempotently, outside the transaction. An orphan token is harmless because the entry is always checked. |
| Counter | `T#<t>#N#<m\|h\|d>#<shard 0..7>` | bucket start (UTC minute, hour or day) | Flat numeric attributes changed with `ADD`: total, per status, per direction, per kind:direction without chunks, files sent, ack overdue, per error code. |
| Pair counter | `T#<t>#NP#<fromPartnerId\|->#<toPartnerId\|->#<m\|h\|d>#<shard 0..3>` | bucket start | The same attributes, per (from, to) partner pair. Serves `partnerIds` (REQ-SEC-015) and `topPartners`. |
| Pair registry | `T#<t>#NPR` | `<fromPartnerId\|->#<toPartnerId\|->` | Lists the pairs a tenant has. Written if absent. |

Shard counts and the batch size are named constants in `packages/search`, set from the G6 check.

### Global secondary indexes on entries

Every GSI's sort key ends in `<createdAt>#<id>`. Each GSI projects only keys plus the attributes
that rarely change: kind, direction, test, messageType, routeId, channelId and the partners. So a
GSI is written when an artifact is created, or when its partners or refs are first set at parse.
It is not written on every stage or status change.

| GSI | PK | SK | Present when |
| --- | --- | --- | --- |
| ByTime | `T#<t>#D#<kind:direction part>#<yyyymm>#<shard 0..7>` | `<createdAt>#<id>` | Always |
| ByFromPartner | `T#<t>#PF#<partnerId>#<yyyymm>#<shard 0..3>` | `<createdAt>#<id>` | fromPartnerId set |
| ByToPartner | `T#<t>#PT#<partnerId>#<yyyymm>#<shard 0..3>` | `<createdAt>#<id>` | toPartnerId set |
| ByBusinessRef | `T#<t>#BR#<yyyymm>#<hash(ref) mod 8>` | `<ref lower><sep><createdAt>#<id>` | businessRef set |
| ByControlRef | `T#<t>#CR#<yyyymm>#<hash(ref) mod 8>` | `<ref lower><sep><createdAt>#<id>` | controlRef set |
| ByStatus (sparse) | `T#<t>#S#<status>#<yyyymm>#<shard 0..7>` | `<createdAt>#<id>` | status is queued, processing, error or discarded |

Partitions are months plus a shard:
- The shard spreads writes, because a `createdAt` sort key only grows, so DynamoDB cannot split a
  hot partition by key range.
- The month bounds how many partitions a 400-day read walks: 14 months times the shards, read
  lazily newest first.
- Routes and channels get no GSI. They are filtered on the projected attributes. WP-851 measures
  whether that is enough.

### How each port promise is served

- **`upsert`** works as follows:
  - It reads the current entries with one strongly consistent `BatchGetItem`.
  - It computes each document's counter contribution with a pure function. The delta is the new
    contribution minus the old one.
  - It writes up to about 40 entries, plus the counter `ADD`s summed across them, in one
    `TransactWriteItems` call. Each entry update is conditioned on the version it replaces (or on
    not existing).
  - A stale or repeated stream record fails its condition. It is dropped as "already indexed" and
    changes no counter. This makes counters exact on stream retries and Lambda re-deliveries.
  - A lost race is re-read and retried. A `TransactionConflict` retries on another counter shard.
  - Other failures are returned as `failedIds`, as today, so the indexer's partial-batch handling
    does not change.
- **`query`** plans one access path, in this order:
  1. ref (exact: one shard per month; prefix: every shard);
  2. filename token (the longest token);
  3. ByStatus, when every status asked for is a sparse one;
  4. partnerId (union of ByFromPartner and ByToPartner);
  5. a small `partnerIds` scope (union per partner);
  6. ByTime, over only the kind:direction parts the filter allows. Chunks are read only with
     `includeChunks`.

  The plan then works like this:
  - The key condition bounds `createdAt` to `[from, to)`.
  - A `FilterExpression` applies the projected immutable fields, and the scope when it fits.
  - A `BatchGetItem` of candidate entries applies the mutable fields (status, stage, ackState)
    and the whole filter, through the same predicate the memory adapter uses.
  - The adapter merges partitions newest first, k-way, walking months backwards lazily. It stops
    at `first + 1` matches or at the read budget (Q-1235).
  - The cursor keeps today's format (`[createdAtMs, id]`, base64url, `packages/search/src/cursor.ts`),
    so it is stateless for every path.
  - `totalCount` is not returned; the port marks it optional and GraphQL does not expose it.
- **`aggregate`** splits `[from, to)` into whole days, whole hours and edge minutes, aligned to
  the output bucket, and sums the counter shards in parallel queries. For example, 400 days of
  daily buckets read about 4,500 small items.
  - A `partnerIds` scope sums the pair counters whose from or to partner is in the scope.
  - Each artifact is counted once under its pair, so an artifact matching both partners is not
    counted twice.
  - `topPartners` ranks partners from the same pair counters (Q-1239).
  - Windows are exact to the minute. Sub-minute edges are Q-1238.
- **Partner scope (REQ-SEC-015)** is part of the plan, as a key path or filter, before any page is
  formed. A page is never filled and then trimmed (Q-1236).
- **Tenant isolation (REQ-SEC-001, REQ-SRCH-002)**: every key starts with `T#<tenantId>#`, built
  in one place. A test walks every access path and every counter read and fails if one reads
  outside the tenant's prefix.
- **Retention**: entries, token items and counters carry TTL `createdAt + metadata retention`,
  400 days by default (REQ-BLOB-003). This is a platform setting, as the OpenSearch ILM policy was
  (Q-1242).
- **Freshness (NFR-05, REQ-SRCH-001)** keeps the same stream, batching window, iterator-age alarm
  and `IndexLagSeconds`.

### What DynamoDB cannot serve well (each gap has a question)

| Port promise | Gap | Question |
| --- | --- | --- |
| Pages hold `first` items while more match | A weak filter over a long window (for example `messageType` alone over 400 days) can read millions of items. Under a read budget the page comes back short, with a cursor. | Q-1235 |
| Scope "in the query" | A scope of more than about 20 partners is applied by the adapter's read loop, not by a key. | Q-1236 |
| Prefix refs newest first | Matches come in ref order and must be collected and sorted. A short prefix over 400 days can match too many. | Q-1237 |
| Stats over any `[from, to)` | Exact to the minute. Sub-minute edges need reads of entries. | Q-1238 |
| `topPartners` over long windows | Cost grows with partner pairs times buckets. No console or API caller uses it today. | Q-1239 |
| Per-tenant metadata retention | `ArtifactIndexDoc` has no TTL, so search items use the platform retention (unchanged from ILM). | Q-1242 |

## Alternatives

- **Keep OpenSearch (ADR-005).** This works and serves every filter. It costs about $1,042 a
  month across the three environments with no traffic, and prod's size would need to grow for
  NFR-04's 900 million documents.
- **OpenSearch Serverless.** Its collections bill a minimum of OpenSearch Compute Units all the
  time, even idle. It is cheaper than prod's domain but not pay-per-use. It also keeps a second
  query engine, a local container and CI service.
- **Aurora PostgreSQL.** Ruled out by the spec owner. It would also put 100 million writes a day on
  the configuration database, which ADR-003 sized for low write volume.
- **New GSIs on the tracking table.** Rejected for four reasons:
  - It needs a CR on the frozen `keys.ts`.
  - It adds index writes on every tracking write in the hot path (REQ-TRK-002, CR-035).
  - It uses up the 20-GSI limit.
  - It ties search schema changes to the pipeline's table.

  A separate table keeps the stream-fed design, the indexer and NFR-05 unchanged.
- **DynamoDB plus Athena inside the port.** Athena answers take seconds to tens of seconds and
  are billed per TB scanned. They would break NFR-04's 500 ms. The Iceberg `artifacts` table also
  holds change rows, not current state, so every query would need a latest-row window. So Athena
  stays for reports and exports (Q-1240).
- **DynamoDB (chosen).** Costs follow use, nothing runs all the time, and the same
  `dynamodb-local` container serves local and CI.

## Consequences

### Cost

These are estimates at us-east-1 on-demand list prices, which the builder of WP-851 confirms:
- $0.625 per million write request units;
- $0.125 per million read request units;
- $0.25 per GB-month on Standard, $0.10 on Standard-IA.

Transactions bill 2 units per KB. Stream reads by the Lambda trigger are free.

- **Writes.** Collapsing versions in the indexer batch leaves about 2.5 versions per document:
  - entry updates in a transaction: about 4 WRU each, so about 10 WRU per document;
  - GSI inserts and the status GSI: about 7 WRU per document;
  - amortized counters: under 1 WRU per document.

  That is about 17 to 20 WRU per document, or **about $11 to $13 per million documents**.
- **Storage.** About 2.5 KB per document with its GSI entries, so about $0.63 per million
  documents held per month on Standard.
- **Reads.**
  - A list page is about 30 RRU, so a tab refreshing every 5 seconds (REQ-WEB-006) costs well
    under a cent an hour.
  - A 400-day dashboard is about 300 RRU.
- **At 10 million documents a month:**
  - writes are about $110 to $130 a month;
  - storage grows to about $80 a month at 13 months held (about $33 on Standard-IA);
  - in total, well under prod's $722.
- **Test and staging with little traffic:** a few dollars a month, instead of $111 and $209.
- **At the design point of 10 million documents a day**, DynamoDB costs more than today's prod
  domain: about $3,500 a month in writes and up to about $2,500 in storage at 400 days. That domain
  is not sized for that load either. The break-even with the current $722 domain is about 40 to
  55 million documents a month. Q-1241 asks the spec owner to confirm that pay-per-use is worth
  this, and whether to use Standard-IA.
- G6 measures the real figures (NFR-10, Q-1243).

### Code

- `packages/search` gains table definitions and pure logic: keys, codec, planner, counter
  contributions and bucket decomposition.
- The DynamoDB adapter lives in `packages/adapters-aws`, the only place AWS SDK imports are
  allowed.
- The memory adapter is unchanged.
- The OpenSearch adapter, query builder, index template, bootstrap, dependency, Compose container
  and CI service are removed (WP-849, WP-849b).

### Contracts

- No frozen contract changes, so there is no CR.
- The port, GraphQL schema, tracking keys and `packages/db/schema` are untouched.
- The port's comment "OpenSearch in AWS and locally" goes stale. It is left as is; a CR is not
  worth it for a comment. WP-850 notes it.

### Spec and other effects

- Sections 4, 5, 6, 7, 15, 16, 17 and 20 change (WP-850).
- ADR-005 becomes "Superseded by ADR-014" when this ADR is accepted.
- The "OpenSearch cluster health not green" alarm and its runbook go away. Throttling alarms on
  the search table and its GSIs take their place.
- **No backfill.** There is no production data (spec owner, no production yet). Test and staging
  are redeployed empty, and the indexer fills the new table from then on.
- A rebuild tool (scan the tracking table, then upsert) is a follow-up for the P7 backlog. It is
  needed after a PITR restore or an iterator age over 24 hours, as it already was with OpenSearch
  (`docs/runbooks/indexer-iterator-age.md`).

## Revisit when

- Q-1235 to Q-1243 are decided, especially if the spec owner rejects short pages (Q-1235). That
  would need either more GSIs, or an engine that scans.
- Gate G6 (or G6-full, CR-131): the seeded check (WP-851) misses NFR-04, NFR-05 or its read budgets,
  transaction conflicts or throttling show up, or the cost per million documents is over budget.
- Traffic passes the break-even of Q-1241 and stays there.
