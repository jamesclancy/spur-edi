# ADR-005: Search engine

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: D-03; section 5 row Search index; section 4; NFR-04, NFR-05; REQ-SEC-001; Q-012

## Context
- The console needs ad-hoc filters, partial-text search and aggregations (section 5).
- NFR-04: p95 under 500 ms for filtered lists and searches over 90 days of data, about 900 million documents.
- NFR-05: p99 under 5 seconds from tracking write to searchable, measured by `IndexLagSeconds`.
- Section 4: DynamoDB Streams trigger an indexer Lambda in AWS; locally the tracking adapter hands changes to the same indexer function in process.
- REQ-SEC-001: OpenSearch queries carry the tenant id and are built only in the search package.

## Decision
The section 20 default: Amazon OpenSearch Service, managed domain.

| Area | Choice | Version policy |
| --- | --- | --- |
| Search index | Amazon OpenSearch Service; OpenSearch container locally | Latest version the service supports |

## Alternatives
- OpenSearch Serverless. Not chosen as the default; the spec gives no reason.
- ClickHouse Cloud. Not chosen as the default; the spec gives no reason.

## Consequences
- Domain and API code use the `SearchIndex` port; the OpenSearch adapter lives in `packages/adapters-aws` and uses `@opensearch-project/opensearch` (Q-012, ADR-011). A memory adapter serves unit tests and `pnpm dev:lite`.
- Detail pages read DynamoDB directly; lists and stats read the index (section 4).
- A managed domain is an always-on cost; section 2's goal is nothing always-on except the database and NAT, which the gatekeeper should weigh at G0.
- Risk from section 20: search index lag behind DynamoDB; mitigated by direct DynamoDB reads on detail pages, index time shown on lists, and an alarm on stream iterator age.

## Revisit when
- Gate G0, if the gatekeeper changes D-03.
- Gate G6: the seeded-index load test misses NFR-04, `IndexLagSeconds` misses NFR-05, or the domain dominates the cost per million documents.
