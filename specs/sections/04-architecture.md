# 4. Architecture

Spur is a set of stateless handlers behind ports. The same handler code runs as Lambda functions in AWS and as Node processes locally; only the adapters change.

```mermaid
flowchart TB
  subgraph CP["Control plane"]
    UI["Web console and CLI<br/>Next.js 16 app and spur CLI"] -->|GraphQL| API["GraphQL API<br/>Yoga and Pothos on Lambda"]
    API -->|SQL| CFG[("Configuration database<br/>Aurora PostgreSQL with RLS")]
  end
  subgraph DP["Data plane"]
    P["Trading partners<br/>SFTP, FTP(S), HTTP, email, AS2"] -->|push or poll| CH["Channels<br/>inbound edge and pollers"]
    CH -->|ingest| J["Engine jobs on SQS<br/>ingest, process, flush, deliver"]
    J -->|deliver through fixed NAT IPs| P
  end
  subgraph S["Shared stores"]
    SNAP[("Snapshots<br/>S3, per tenant")]
    PAY[("Payloads<br/>S3, per file and per chunk")]
    TRK[("Tracking<br/>DynamoDB")]
    SRCH[("Search<br/>OpenSearch")]
    AN[("Analytics<br/>Iceberg on S3, Athena")]
  end
  CFG -->|compiled on change| SNAP
  J -->|reads| SNAP
  J -->|writes| PAY
  J -->|writes| TRK
  TRK -->|Streams to indexer| SRCH
  TRK -->|Streams to Firehose| AN
  API -->|details and actions| TRK
  API -->|lists and stats| SRCH
```

People change configuration through the API, and a compiled snapshot is all the workers read, so the hot path never waits on Aurora. The API reads the tracking store for details and actions, and the search index for lists.

## Logical components

| Component | Responsibility | AWS runtime | Local runtime |
| --- | --- | --- | --- |
| Web console (`apps/web`) | All UI | Next.js via OpenNext: CloudFront, Lambda, S3 | `next dev` on port 3000 |
| GraphQL API (`apps/api`) | Every read and write for the UI and CLI | Lambda behind API Gateway HTTP API | Node HTTP server on port 4000, same Yoga instance |
| Engine workers (`apps/worker`) | Ingest, process, flush and deliver jobs (section 8) | One Lambda per job queue, SQS event source with batching | One Node process consuming all queues |
| Scheduler | Starts polling runs on cron | EventBridge Scheduler sending to SQS | `node-cron` inside the worker process |
| Inbound edge | Accepts pushed files | API Gateway route, S3 events, Transfer Family (SFTP, AS2), SES inbound | HTTP route on the API server, folder watcher, SFTP container |
| Script runtime | Runs mapping and hook scripts | QuickJS WASM inside the process worker | Same |
| Object store | Payload bytes, one object per file or per chunk of documents | S3 with SSE-KMS | S3-compatible container under a permissive license |
| Configuration database | Partners, channels, routes, rules, grammars, mappings, code lists, users, audit | Aurora PostgreSQL Serverless v2 through RDS Proxy | PostgreSQL 17 container |
| Config snapshots | Compiled, versioned configuration per tenant for the hot path | S3 objects plus a version pointer in DynamoDB | Local S3 container, or memory |
| Tracking store | Artifacts, lineage, leases, runs, merge batches, counters, dedupe, control numbers, state | DynamoDB on-demand with Streams and TTL | DynamoDB Local container, or memory |
| Search index | Console lists, filters, search, dashboard aggregations | Amazon OpenSearch Service, fed by a Streams indexer Lambda | OpenSearch container fed in-process, or memory |
| Analytics | Long-term reporting | Streams to Firehose to S3 (Apache Iceberg), queried with Athena | Not run locally |
| Queues | Hand-off between jobs | SQS standard queues, one DLQ each | ElasticMQ (SQS API) or in-memory |
| Secrets | Channel credentials, keys | Secrets Manager with KMS | `.env.local` file adapter |
| Identity | Sign-in and tokens | Cognito (OIDC) | `mock-oauth2-server` container |

## Ports

`packages/ports` holds the only interfaces that touch the outside world. Domain and engine code MUST depend on ports only, never on AWS SDKs (REQ-ARC-001).

```ts
export interface BlobStore {
  put(key: string, body: Readable | Uint8Array, meta: BlobMeta): Promise<BlobRef>;
  get(key: string, range?: { offset: number; length: number }): Promise<Readable>;
  presignGet(key: string, ttlSeconds: number): Promise<string>;
  presignPut(key: string, ttlSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
}
export interface JobQueue {
  send(queue: QueueName, jobs: Job[], opts?: { delaySeconds?: number }): Promise<void>; // batched
}
export interface JobConsumer { // local only; Lambda uses event source mappings
  start(handlers: Record<QueueName, JobHandler>): Promise<() => Promise<void>>;
}
export interface TrackingStore { // DynamoDB in AWS and locally; memory for unit tests
  getArtifact(tenantId: string, id: string): Promise<Artifact | null>;
  takeLease(tenantId: string, id: string, expect: { stage: Stage }, leaseSeconds: number): Promise<Artifact | null>;
  writeChildren(tenantId: string, parentId: string, children: NewArtifact[]): Promise<void>; // idempotent, batched
  completeStage(tenantId: string, id: string, result: StageResult): Promise<void>;
  allocateCounter(tenantId: string, key: string, owner: { artifactId: string; callIndex: number }): Promise<bigint>;
  // runs, merge batches, dedupe, control numbers, state: full list in packages/ports/tracking.ts
}
export interface SearchIndex { // OpenSearch in AWS and locally; memory for unit tests
  upsert(docs: ArtifactIndexDoc[]): Promise<void>;
  query(tenantId: string, filter: ArtifactFilter, page: PageRequest): Promise<Page<ArtifactIndexDoc>>;
  aggregate(tenantId: string, spec: StatsSpec): Promise<StatsResult>;
}
export interface ConfigSnapshots {
  current(tenantId: string): Promise<CompiledConfig>; // cached by version in worker memory
  publish(tenantId: string, config: CompiledConfig): Promise<number>; // returns new version
}
export interface ScheduleStore {
  upsert(id: string, cron: string, timezone: string, target: Job): Promise<void>;
  remove(id: string): Promise<void>;
}
export interface SecretStore {
  get(ref: string): Promise<Record<string, string>>;
  put(ref: string, value: Record<string, string>): Promise<string>; // returns ref
}
export interface Clock { now(): Date }
export interface Mailer { send(msg: MailMessage): Promise<void> }
export interface TokenVerifier { verify(bearer: string): Promise<Principal> }
export interface ScriptRuntime { // QuickJS WASM by default; isolated-vm fallback (ADR-004)
  open(limits: ScriptLimits): Promise<ScriptSession>; // one per translate job, reused across a chunk
}
export interface ScriptSession {
  run(bundle: ScriptBundle, input: ScriptInput, host: ScriptHost): Promise<ScriptResult>; // fresh context per document; side effects buffered in the result
  close(): Promise<void>;
}
```

`SPUR_RUNTIME=aws|local|memory` selects the adapter set at process start (REQ-ARC-002). A shared contract test suite per port MUST pass against every adapter (REQ-ARC-003).

## AWS topology

- REQ-ARC-006 Workers never query Aurora on the hot path. Every configuration change publishes a compiled snapshot per tenant to S3 (routes, rules, grammars, published mapping bundles, code lists, envelope profiles, partners with identifiers and groups, and channels with `secret_ref` only, never secret values) and bumps a version pointer in DynamoDB. Workers cache snapshots by version.
- One VPC per environment. Only the API, `poll-channel`, `job-deliver` and `migrate` functions run inside it: the API reaches Aurora through RDS Proxy, and channel traffic leaves through a NAT gateway with Elastic IPs so partners can allowlist fixed source addresses. The UI shows these IPs (REQ-ARC-004).
- Ingest, process, flush and indexer functions run outside the VPC and use DynamoDB, S3, SQS and OpenSearch over IAM-authenticated endpoints.
- Lambda functions: `api`, `job-ingest`, `job-process`, `job-flush`, `job-deliver`, `poll-channel`, `inbound-http`, `indexer`, `housekeeping`, `migrate`.
- Every job queue has a DLQ with `maxReceiveCount` 5. SQS batch size 10 with partial batch responses. Reserved concurrency on `job-deliver` and `poll-channel` protects partner endpoints.
- Files above the configured size cap (default 50 MB) fail with `FILE_TOO_LARGE` in v1. A Fargate path for large files is v1.1.

## Local topology

- `pnpm dev` starts Docker Compose (postgres, dynamodb-local, opensearch, s3, elasticmq, mock-oauth2-server, mailpit, greenmail, sftp, ftp, partner-simulator) and three processes: api, worker with scheduler, web.
- Locally the tracking adapter hands changes to the indexer in-process; in AWS, DynamoDB Streams triggers the indexer Lambda. Both call the same indexer function.
- `pnpm dev:lite` needs only Postgres: memory tracking store, memory search index, memory queue, and a local folder as blob store.
- Lambda handlers are thin wrappers. Local entry points call the same functions, so no Lambda emulator is needed (REQ-ARC-005).
