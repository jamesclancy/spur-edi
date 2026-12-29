import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inject } from 'vitest';

/** The local stack environment on this run's containers, with its own bucket, table and queues. */
export function stackEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const id = randomUUID();
  const sqs = inject('sqsEndpoint');
  const credentials = inject('s3Credentials');
  const queue = (name: string) => `${sqs}/000000000000/q-${id}-${name}`;
  return {
    SPUR_AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    SPUR_AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    SPUR_S3_ENDPOINT: inject('s3Endpoint'),
    SPUR_S3_BUCKET: `b-${id}`,
    SPUR_SQS_ENDPOINT: sqs,
    SPUR_SQS_INGEST_URL: queue('ingest'),
    SPUR_SQS_PROCESS_URL: queue('process'),
    SPUR_SQS_FLUSH_URL: queue('flush'),
    SPUR_SQS_DELIVER_URL: queue('deliver'),
    SPUR_SQS_LARGE_URL: queue('large'),
    SPUR_SQS_WEBHOOK_URL: queue('webhook'),
    SPUR_DYNAMODB_ENDPOINT: inject('dynamoEndpoint'),
    SPUR_DYNAMODB_TABLE: `t-${id}`,
    SPUR_OPENSEARCH_URL: inject('opensearchUrl'),
    SPUR_SECRETS_FILE: join(tmpdir(), `spur-${id}.env`),
    ...overrides,
  };
}
