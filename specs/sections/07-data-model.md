# 7. Data model

Three stores, each sized for its load: PostgreSQL for configuration (small, relational, edited by people), DynamoDB for pipeline tracking (about 100 million writes a day at the design point), and OpenSearch for console queries. S3 holds every payload byte immutably, in one object per file or per chunk of documents, never one per document.

## Configuration database (PostgreSQL)

```sql
-- tenancy and identity
tenant (id uuid pk, slug text unique, name text, settings jsonb, created_at timestamptz)
app_user (id uuid pk, oidc_subject text unique, email text, name text)
membership (tenant_id, user_id, role text check (role in ('admin','developer','operator','viewer')), pk (tenant_id, user_id))
api_key (id, tenant_id, name, key_hash, scopes text[], created_by, last_used_at, revoked_at)

-- partners
partner (id, tenant_id, code, name, is_self bool, active bool, ack_sla_minutes int null, attributes jsonb, unique (tenant_id, code))
partner_identifier (id, tenant_id, partner_id, standard text, qualifier text, value text, unique (tenant_id, standard, qualifier, value))
partner_group (id, tenant_id, code, name)
partner_group_member (tenant_id, group_id, partner_id, pk (group_id, partner_id))
envelope_profile (id, tenant_id, partner_id null, editype, settings jsonb)

-- formats and mappings
grammar (id, tenant_id null /* null = shared pack */, editype, message_type, version int, status text /* draft|published|retired */, extends_id null, body jsonb, checksum, unique (tenant_id, editype, message_type, version))
mapping (id, tenant_id, code, name, from_editype, from_message_type, to_editype, to_message_type, current_version_id)
mapping_version (id, tenant_id, mapping_id, version int, source text, compiled_js text, source_map text, sdk_version, source_hash, status /* draft|published */, notes, created_by, created_at)
mapping_test_case (id, tenant_id, mapping_id, name, input_blob_key, ctx_fixture jsonb, expected_blob_key)
translation_rule (id, tenant_id, from_editype, from_message_type, alt text default '', from_partner_id null, from_group_id null, to_partner_id null, to_group_id null, mapping_id, pinned_version_id null, priority int default 0, active bool)
code_list (id, tenant_id, code, name, columns text[], updated_at)
code_list_entry (tenant_id, list_id, key text, values jsonb, unique (list_id, key))

-- flow configuration
channel (id, tenant_id, code, name, direction /* in|out */, type, settings jsonb, secret_ref null, schedule_cron null, timezone, filename_template null, archive bool, active bool)
route (id, tenant_id, code, name, mode /* translate|passthrough */, active bool, settings jsonb)
route_inbound (id, tenant_id, route_id, channel_id, editype, message_type null, fixed_from_partner_id null, fixed_to_partner_id null, unknown_partner_policy, seq)
route_outbound (id, tenant_id, route_id, channel_id, editype null, message_type null, to_partner_id null, to_group_id null, test_indicator null /* 'T'|'P', Q-027 */, envelope_profile_id null, merge_policy jsonb, seq)

-- governance and snapshots
audit_event (id, tenant_id, actor_id, action, entity_type, entity_id, before jsonb, after jsonb, at)
config_bundle (id, tenant_id, version, manifest jsonb, blob_key, source_env, created_by, created_at)
config_snapshot (tenant_id, version int, blob_key, checksum, created_at, pk (tenant_id, version))
```

## Tracking store (DynamoDB)

One table per environment, on-demand capacity, point-in-time recovery, TTL attribute `ttl`, Streams with new and old images. Keys are defined once in `packages/tracking/src/keys.ts`.

| Item | PK | SK | Main attributes | Expires |
| --- | --- | --- | --- | --- |
| Artifact | `T#<t>#A#<artifactId>` | `META` | kind, direction, stage, status, editype, messageType, partners, businessRef, controlRef, test, filename, blob ref (key, offset, length), tree ref, runId, routeId, channelId, parentIds, mappingVersionId, attempt, leaseUntil, error, counted (only when false, CR-031), ackState, ackDueAt, version, timestamps | Metadata retention |
| Child link | `T#<t>#A#<parentId>` | `C#<childId>` | child kind, stage, status | With parent |
| Event | `T#<t>#A#<artifactId>` | `E#<isoTime>#<seq>` | level, code, message, data (state changes and errors only) | 90 days |
| Run | `T#<t>#R#<runId>` | `META` | trigger, routeId, status, open (while roots may still be added), start and end | Metadata retention |
| Run counter shard | `T#<t>#R#<runId>` | `N#<00..15>` | pending, ok, error (applied in the same transaction as the artifact write each describes, CR-031) | Metadata retention |
| Merge batch | `T#<t>#MB#<mergeKey>` | `B#<batchId>` | status, flushAt, memberCount, bytes (the sum of the members' size, CR-040) | 30 days |
| Merge member | `T#<t>#MB#<mergeKey>` | `M#<batchId>#<artifactId>` | ref to the serialized document, size (its bytes, CR-040) | 30 days |
| Counter | `T#<t>#CTR#<key>` | `META` | value (atomic `ADD`) | Never |
| Counter allocation | `T#<t>#A#<artifactId>` | `CTR#<key>#<callIndex>` | value (the first value of a range), count (for a range, CR-040) | With artifact |
| Inbound seen | `T#<t>#SEEN#<channelId>#<sha256>` | `<filename>` | firstArtifactId, seenAt | Duplicate window |
| Control number | `T#<t>#CN#<partnerId>#<standard>#<level>#<direction>` | `<value>` | artifactId (inbound numbers, REQ-ENV-004; outbound X12 group numbers, level `gs`, naming the file a 997 or 999 matches, CR-034) | Metadata retention |
| State entry | `T#<t>#ST#<namespace>` | `<key>` | value, version; `sys.channel.<channelId>` / `health`: channel poll and delivery health (Q-049), the source of `Channel.lastSuccessAt` (CR-033) | Optional TTL |
| Config pointer | `T#<t>#CFG` | `META` | snapshot version, blob key | Never |

| Index | PK | SK | Purpose |
| --- | --- | --- | --- |
| GSI1 ack match (sparse) | `T#<t>#CTL#<partnerId>#<controlRef>` | createdAt | Match inbound acknowledgements to outbound interchanges |
| GSI2 ack due (sparse) | `ACKDUE#<yyyymmddhh>#<0..7>` | ackDueAt | Overdue sweep over items with `ackState = expected` |
| GSI3 stuck leases (sparse) | `PROC#<0..15>` | leaseUntil | Crash-recovery sweep over items in `processing` |
| GSI4 run list (sparse) | `T#<t>#RUNS` | `<startedAt>#<runId>` | List a tenant's runs by start time (CR-033) |
| GSI5 queued (sparse) | `QUEUED#<0..15>` | updatedAt | Safety-net sweep over items in `queued` whose job may be lost |
| GSI5 merge files (sparse), CR-036 | `MERGEQ#<0..15>` | updatedAt | Lost-flush sweep over merge batch files waiting for their flush |

## Search index (OpenSearch)

- Monthly indices `artifacts-YYYY.MM` from one index template; an index lifecycle policy deletes them after metadata retention.
- Each document is the artifact item without payload: every filter field, filename as text and keyword, business and control references as lowercase keywords, timestamps.
- Documents are routed by tenant id. The indexer writes with external versioning from the item’s `version`, so a late stream record never overwrites newer state.
- Dashboard numbers are date-histogram aggregations on the index.

## Analytics

Streams feed Amazon Data Firehose, which writes Apache Iceberg tables `artifacts` and `artifact_events` to S3, partitioned by tenant and day. Athena queries them for long-range reports and exports.

## Rules

- REQ-DB-001 Every configuration table carries `tenant_id` and row-level security: `tenant_id = current_setting('app.tenant_id')::uuid`. The application role cannot bypass RLS. Repositories set `app.tenant_id` in each transaction. Child tables carry `tenant_id` too, with a composite foreign key to the parent's `(tenant_id, id)`. Shared grammar rows (`tenant_id` null) are readable by every tenant and writable by none. `app_user` is global and reached only through controlled lookups by OIDC subject or by membership in the current tenant.
- REQ-DB-004 Every `jsonb` column has a Zod schema in `packages/domain`; writes validate before insert. Per-type channel settings schemas live in `packages/channels` and register with the write helper; `packages/domain` holds the base channel schema.
- REQ-DB-005 Migrations are expand-then-contract: a release never needs old and new code to disagree about a column.
- REQ-DB-006 Secrets never appear in any store. `channel.secret_ref` points to the SecretStore.
- REQ-DB-007 Migrations are forward-only: drizzle-kit output plus hand-written SQL for RLS and roles. Re-running is a no-op. There are no down migrations; a bad release is fixed forward.
- REQ-TRK-001 Only `packages/tracking` builds keys. Every tenant item’s partition key starts with `T#<tenantId>#`. System sweep indexes (GSI2, GSI3, and both GSI5 families, `QUEUED#` and `MERGEQ#`) carry `tenantId` as an attribute.
- REQ-TRK-002 Write budget: on the happy path, all stages included, at most 15 write units per document in a file of 500 documents and 28 for a single-document file. Each control number allocated adds 2 (CR-031). An integration test counts writes per scenario and fails above budget. Index writes fall outside this budget; each change request that adds an index records its index writes (CR-035).
- REQ-TRK-003 Any key that can exceed 500 updates a second is sharded. Run counters use 16 shards summed on read. Counts are exact: the store applies each one in the same conditional transaction as the write it describes, and only a snapshot of all 16 shards proves that a run has no pending work (CR-031).
- REQ-TRK-004 Items stay under 100 KB. Trees and error details over 4 KB go to S3 with a pointer.
- REQ-TRK-005 `artifact(id)` and `trace` read DynamoDB; lists, search and stats read OpenSearch.
- REQ-SRCH-001 Index lag p99 under 5 seconds at design load. Alarm when the Streams iterator age passes 60 seconds.
- REQ-SRCH-002 The query builder always adds the tenant filter. A test walks every query path and fails if one lacks it.

## Object storage layout

```text
s3://spur-<env>-payloads/
  t/<tenantId>/in/<yyyy>/<mm>/<dd>/<fileArtifactId>                       inbound bytes as received
  t/<tenantId>/proc/<yyyy>/<mm>/<dd>/<fileArtifactId>/<chunkNo>.cdx         trees and outputs for one chunk
  t/<tenantId>/out/<yyyy>/<mm>/<dd>/<fileArtifactId>                      outbound bytes as sent
  t/<tenantId>/out/<yyyy>/<mm>/<dd>/as2/<fileArtifactId>/<filename>       copy an AS2 send transfers, so the partner sees the file name (Q-134, Q-264)
  t/<tenantId>/inbox/<channelId>/<uploadId>                               push drop zone; S3 event triggers ingest
  t/<tenantId>/tests/<mappingId>/<caseId>/{input,expected}
  t/<tenantId>/config/<version>.json.zst                                  config snapshot
  t/<tenantId>/bundles/<bundleId>.zip
  t/<tenantId>/archive/<channelId>/<yyyy>/<mm>/<filename>                 optional long-term channel archive
  t/<tenantId>/archive/<channelId>/<yyyy>/<mm>/<filename>.<artifactId>    a later file of the same name in the same month with other bytes (Q-269); the same bytes are not copied twice
```

- REQ-BLOB-001 Objects are written once. A new stage writes new objects.
- REQ-BLOB-002 Object metadata carries tenant id, artifact id and SHA-256; reads verify the hash. A staged upload under `t/<tenantId>/uploads/` is written by the client and has no hash, so it is read unverified (Q-260).
- REQ-BLOB-003 Retention: payloads 90 days and metadata 400 days by default, configurable per tenant; the archive prefix has its own lifecycle.
- REQ-BLOB-004 Never one object per document. A document’s raw bytes are a byte range of its inbound file. Its tree and translated output are records in its chunk object (`.cdx`), addressed by offset and length. A chunk holds up to 500 documents of the inbound file and 16 MB. Translated outputs do not count towards the 500, only towards the 16 MB (Q-265).
- REQ-BLOB-005 A `.cdx` object starts with an index header of record offsets, and each record is an independent zstd frame, so one ranged GET returns one document’s tree or output.
