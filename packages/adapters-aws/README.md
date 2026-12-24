# @spur/adapters-aws

Adapters for the ports that need the AWS SDK, plus the OpenSearch search index. Endpoint overrides
point S3, SQS and DynamoDB at the local containers (section 6, Q-012).

## Local adapter set

`createLocalStackAdapters(process.env)` builds the `SPUR_RUNTIME=local` set (REQ-ARC-002) against
the Docker Compose stack (`pnpm stack:up`, see `docker/README.md`). `createAdapters('local')` in
`@spur/adapters-local` throws and points here, because AWS SDK imports may not leave this package.

```ts
import { createLocalStackAdapters } from '@spur/adapters-aws';

const adapters = await createLocalStackAdapters(process.env, { logger });
const stop = await adapters.consumer.start(handlers);
// at shutdown
await stop();
await adapters.close();
```

At start it contacts every service and creates the tracking table, bucket, queues (each with a DLQ)
and search template when they are absent. This is for development only; in AWS they come from CDK.
A service that is down fails the start with an error naming it.

`onTrackingChange` receives the changes of the set's own tracking store (section 4 local topology:
the local tracking adapter hands its changes to the indexer in-process). Each write waits for the
hook, so a hook that returns a promise holds the write until it settles. Building the set makes no
tracking change, so the hook can close over an indexer built afterwards from the set's `search` and
`clock`. Without it the store reads no old images.

```ts
let indexer: InProcessIndexer | undefined;
const adapters = await createLocalStackAdapters(process.env, {
  logger,
  onTrackingChange: (records) => indexer?.(records),
});
indexer = createInProcessIndexer({ search: adapters.search, clock: adapters.clock, metrics, logger });
```

| Port | Adapter |
| --- | --- |
| `blobs` | `S3BlobStore` |
| `queue`, `consumer` | `SqsJobQueue`, `SqsJobConsumer` |
| `tracking` | DynamoDB tracking store |
| `search` | `OpenSearchIndex` |
| `configSnapshots` | `BlobConfigSnapshots` over `blobs` and `tracking` |
| `schedules`, `secrets`, `clock`, `tokens`, `scripts` | node-cron, env file, system clock, static tokens, QuickJS |
| `mailer` | `MemoryMailer`: keeps messages in memory and sends nothing |

### Environment

Every variable is optional. The defaults match `docker/compose.yaml`; if you change a port or a
credential in `docker/.env`, set the matching variable here too.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SPUR_AWS_REGION` | `us-east-1` | Signing region |
| `SPUR_AWS_ACCESS_KEY_ID` | `devonlyaccesskey` | Dev-only credential of the containers |
| `SPUR_AWS_SECRET_ACCESS_KEY` | `dev-only-secret-key` | Dev-only credential of the containers |
| `SPUR_S3_ENDPOINT` | `http://127.0.0.1:7070` | S3-compatible server |
| `SPUR_S3_BUCKET` | `spur-local-payloads` | Payload bucket |
| `SPUR_S3_FORCE_PATH_STYLE` | `true` | Bucket in the path instead of the host name |
| `SPUR_SQS_ENDPOINT` | `http://127.0.0.1:9324` | ElasticMQ |
| `SPUR_SQS_INGEST_URL`, `SPUR_SQS_PROCESS_URL`, `SPUR_SQS_FLUSH_URL`, `SPUR_SQS_DELIVER_URL` | `<SPUR_SQS_ENDPOINT>/000000000000/spur-local-<queue>` | Queue URLs |
| `SPUR_SQS_WAIT_SECONDS` | `20` | Long-poll wait, 1 to 20 |
| `SPUR_DYNAMODB_ENDPOINT` | `http://127.0.0.1:8000` | DynamoDB Local |
| `SPUR_DYNAMODB_TABLE` | `spur-local-tracking` | Tracking table |
| `SPUR_DYNAMODB_TIMEOUT_MS` | `3000` | Timeout per attempt, at most 4500; a call makes at most 2 attempts, so it rejects before the script runtime's 10 s host-read bound (Q-248) |
| `SPUR_OPENSEARCH_URL` | `http://127.0.0.1:9200` | OpenSearch |
| `SPUR_QUEUE_VISIBILITY_SECONDS` | `30` | Visibility timeout of queues created at start; existing queues keep theirs |
| `SPUR_SECRETS_FILE` | `.env.local` | Secrets file |
| `SPUR_STATIC_TOKENS` | `{}` | JSON object of bearer token to principal |

## Blob reads

`S3BlobStore.get` verifies the SHA-256 on a full read. A ranged read fetches only its range, so it
checks the object's size against its metadata, not the hash.

## Stopping an outbound send

`AwsS3ChannelClient.put` and `AwsAs2TransferTransport.startSend` pass the deliver stage's stop
signal to the SDK. An abort cancels the request, the SDK does not retry it, and the call rejects
with a `timeout` failure (`CHANNEL_UNREACHABLE`). A signal that has already aborted sends nothing.

A request that AWS accepted before the abort cannot be taken back. If Transfer Family accepted a
`StartFileTransfer` but its answer had not arrived, the retry sends the AS2 file a second time. In
the same short window an S3 object can still appear under its key; the retry then finds it or
writes it again. Delivery is at least once (REQ-ENG-006).
