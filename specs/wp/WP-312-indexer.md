# WP-312: Indexer: in-process and Streams entry points
Phase: P3 · Packages: packages/search (indexer function), apps/indexer (new), packages/adapters-aws (change hook on the DynamoDB item table) · Depends on: WP-011, WP-301, WP-010
Requirements: REQ-SRCH-001, REQ-SRCH-002, REQ-TRK-005, NFR-05; section 4 "Local topology" (in-process indexer) and Lambda `indexer`; section 7 "Search index" (external versioning); section 16 metric `IndexLagSeconds`

## Goal
One indexer function turns tracking change records into search documents. It keeps only artifact items (`META` of `T#<t>#A#<id>`), maps each new image to an `ArtifactIndexDoc` with WP-011's `toIndexDoc`, and upserts them in bulk with external versioning from the item's `version`, so a late or repeated record never overwrites newer state. It emits `IndexLagSeconds` from the record's write time to the upsert. Two entry points call it: `apps/indexer`'s Streams Lambda entry (a DynamoDB Streams event with new and old images), and an in-process entry in `packages/search` that the local tracking adapters call after each committed write (section 4). The memory tracking store already has an `onChange` hook; the DynamoDB item table gets the same hook so `pnpm dev` on DynamoDB Local feeds OpenSearch in-process.

## Inputs
- Section 7 search index rules (routing by tenant, external version), REQ-SRCH-001, 002, REQ-TRK-005; section 4 local topology; section 16 metrics.
- `@spur/search` `toIndexDoc`, `buildBulkUpsert`, index names and template (WP-011); `SearchIndex.upsert` (OpenSearch adapter in `adapters-aws`, memory adapter in `adapters-local`).
- `TrackingChangeRecord` and `onChange` in `packages/adapters-local/src/tracking-memory.ts`; `packages/adapters-aws/src/dynamo-item-table.ts` (WP-010).
- WP-301 logger and metrics helpers, passed in by the entry points: `packages/search` does not import `packages/engine` (dependency arrows point inward, section 6).

## Deliverables
- `packages/search/src/indexer.ts`: `indexChanges(records, deps)` (filter artifact items, map, dedupe per id keeping the highest version, bulk upsert, lag metric). `REMOVE` records (TTL expiry) leave the index to its lifecycle policy.
- `packages/search/src/in-process.ts`: `createInProcessIndexer(deps)` returning an `onChange` callback that queues records and indexes them off the write path, with back-pressure and error logging. The local worker and the local API process wire it to their tracking adapter in WP-310.
- `apps/indexer/` (new, `@spur/indexer`): `src/lambda.ts` parsing the Streams event with Zod and converting DynamoDB attribute values to items, returning batch item failures.
- An `onChange` option on the DynamoDB item table in `adapters-aws`, emitting the same `TrackingChangeRecord` shape after each committed write (new image from the write, old image when the write returns it).

## Acceptance criteria
- [ ] AC1 Records for version 3 then version 2 of the same artifact leave the index at version 3 (section 18 minimum "out-of-order records never regress state", section 7 external versioning).
- [ ] AC2 Each upserted batch emits `IndexLagSeconds` with the age of the oldest record (section 18 minimum "lag metric emitted", REQ-SRCH-001).
- [ ] AC3 Only artifact `META` items are indexed; child links, events, counters and other items are ignored.
- [ ] AC4 Every document is routed by and carries its tenant id; a query through the tenant-scoped builder for tenant B never returns tenant A's documents (REQ-SRCH-002).
- [ ] AC5 A Streams event of 100 records gives one bulk call, and a failing record is reported as a batch item failure (section 4 indexer Lambda).
- [ ] AC6 The in-process entry with the memory tracking store indexes a stage completion into the memory search index; with DynamoDB Local and OpenSearch containers it does the same within 5 seconds (section 4 local topology, NFR-05 local check).

## Test plan
- Unit tests in `packages/search/test/indexer/` and `apps/indexer/test/`; integration tests against DynamoDB Local and OpenSearch in the CI integration job.

## Out of scope
- Analytics through Firehose (WP-609). The Streams wiring in CDK and the iterator-age alarm (WP-602, WP-605).

## Size
About 900 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
