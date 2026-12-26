# OpenSearch cluster health is not green

`spur:alarm-id` = `opensearch-cluster-health`. Alarm `spur-<env>-opensearch-cluster-health`. Fires
when `ClusterStatus.yellow` or `ClusterStatus.red` of `spur-<env>-search` reaches 1.

## What it means

Yellow: replica shards are unassigned; searches work, but a node loss could lose data. Red: a
primary shard is unassigned; some searches fail and writes to that index fail.
INSUFFICIENT_DATA: the domain reports no `ClusterStatus` at all, so it is deleted, renamed or
unreachable; treat it like red.

## First checks

- Dashboard: "OpenSearch cluster status" (CPU, status); in the OpenSearch console, free storage,
  JVM memory pressure and the node count.
- `GET _cluster/allocation/explain` through the IAM-signed endpoint (an operator role the domain's
  policy names).
- `indexer-iterator-age`: whether writes are piling up. Indexer logs carry `tenantId` and
  `traceId` for failed writes.

## Likely causes

- A node replaced during a blue/green update or an AZ event (yellow, clears by itself).
- Storage full (`FreeStorageSpace`), which blocks writes and allocation.
- JVM memory pressure from heavy queries.

## Actions

- Yellow during a service update: wait, then confirm it clears.
- Storage: raise `search.volumeSizeGiB` or check the ISM policy that deletes old indexes.
- Red: restore from the automated snapshot only if allocation cannot recover; tracking stays in
  DynamoDB, so a reindex rebuilds the index.

## Escalate

Red for any time, or yellow for more than an hour: open an AWS support case.
