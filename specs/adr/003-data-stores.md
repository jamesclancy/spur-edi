# ADR-003: Data stores

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: D-02; section 5 rows Configuration database, Tracking store, Analytics, ORM and migrations, Compression; section 4; REQ-ARC-006; REQ-DB-001; NFR-01, NFR-04, NFR-05, NFR-12

## Context
- D-02 (section 20) asks which stores carry 10 million documents a day (NFR-01), with peaks of 1,000 a second (NFR-02).
- Section 5: the configuration data is relational, needs uniqueness and RLS, and has low write volume. Tracking needs horizontal write scaling for about 100 million writes a day and conditional writes for leases. Long-range reporting must not load the tracking store.
- REQ-ARC-006: workers never query Aurora on the hot path; they read compiled snapshots from S3 with a version pointer in DynamoDB.
- REQ-DB-001: every configuration table carries `tenant_id` and row-level security.
- NFR-04 (console queries p95 under 500 ms over 90 days, about 900 million documents) and NFR-05 (index freshness p99 under 5 seconds) shape the search side, decided in ADR-005.
- NFR-12: point-in-time recovery for DynamoDB and Aurora, 35 days in prod; S3 versioning on payloads.

## Decision
The section 20 default: Aurora PostgreSQL for configuration; DynamoDB for pipeline tracking; OpenSearch for console search; S3 and Athena for analytics.

| Area | Choice | Version policy |
| --- | --- | --- |
| Configuration database | PostgreSQL 17; Aurora PostgreSQL Serverless v2 in AWS | Match Aurora's supported major |
| Tracking store | Amazon DynamoDB on-demand with Streams and TTL; DynamoDB Local in development | AWS SDK for JavaScript v3 |
| Analytics | Amazon Data Firehose to S3 as Apache Iceberg tables, queried with Athena | Managed |
| ORM and migrations | Drizzle ORM, drizzle-kit (configuration database only) | Latest |
| Compression | zstd from `node:zlib` | Node 24 built-in |

Payload bytes live in S3, one object per file or per chunk of documents (section 4). The search engine itself is ADR-005.

## Alternatives
- Postgres only. Not chosen: section 20 says it fails the write volume.
- DynamoDB only. Not chosen: section 20 says it gives weak ad-hoc search.
- Aurora DSQL. Not chosen as the default; section 20 says only "check current limits" and gives no further reason.

## Consequences
- Domain and engine code reach the stores only through ports in `packages/ports`: `TrackingStore`, `SearchIndex`, `ConfigSnapshots`, `BlobStore` (REQ-ARC-001). The configuration database is reached through `packages/db` repositories that set `app.tenant_id` in each transaction.
- Drizzle is used for the configuration database only; DynamoDB access goes through the AWS SDK v3 in `packages/adapters-aws`.
- DynamoDB Streams feed both the search indexer and Firehose, so there is one write path for tracking.
- Chunk objects and archives are compressed with zstd from Node's built-in `node:zlib`, adding no dependency.
- Risks from section 20: request costs at volume (S3 PUTs, SQS requests, DynamoDB writes); search index lag behind DynamoDB; merge-per-run correctness under concurrency.

## Revisit when
- Gate G0, if the gatekeeper changes D-02.
- Gate G6: load tests show the stores miss NFR-01, NFR-02, NFR-04 or NFR-05, or the cost per million documents is over budget.
- Aurora DSQL limits, once checked, meet the configuration database's needs (RLS, uniqueness).
