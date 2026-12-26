import { randomUUID } from 'node:crypto';
import { GetObjectTaggingCommand } from '@aws-sdk/client-s3';
import { CreateQueueCommand } from '@aws-sdk/client-sqs';
import { makeJob, readAll } from '@spur/ports/contract';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  type AwsAdapterSet,
  bootstrapBucket,
  bootstrapSearchIndex,
  bootstrapTrackingTable,
  createAwsAdapters,
  openSearchTransport,
} from '../../src/index.ts';

// WP-604b test plan: the `aws` set against the emulators. Endpoints and placeholder credentials
// come only from the test harness option; the environment is the one a deployment sets, with
// AWS host names in its queue URLs (Q-697: moto for SQS and Secrets Manager, the compose S3 server
// and OpenSearch as the other suites use them).

const moto = {
  endpoint: inject('motoEndpoint'),
  credentials: { accessKeyId: 'testing', secretAccessKey: 'testing' },
};
const run = randomUUID().slice(0, 8);
const ACCOUNT = '123456789012';
const QUEUE = `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/spur-${run}`;
const TENANT = '0190a000-0000-7000-8000-000000000001';

const env: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'us-east-1',
  SPUR_S3_BUCKET: `spur-${run}-payloads`,
  SPUR_SQS_INGEST_URL: `${QUEUE}-ingest`,
  SPUR_SQS_PROCESS_URL: `${QUEUE}-process`,
  SPUR_SQS_FLUSH_URL: `${QUEUE}-flush`,
  SPUR_SQS_DELIVER_URL: `${QUEUE}-deliver`,
  SPUR_SQS_LARGE_URL: `${QUEUE}-large`,
  SPUR_SQS_INGEST_ARN: `arn:aws:sqs:us-east-1:${ACCOUNT}:spur-${run}-ingest`,
  SPUR_DYNAMODB_TABLE: `spur-${run}-tracking`,
  SPUR_OPENSEARCH_URL: 'https://search-spur-test.us-east-1.es.amazonaws.com',
  SPUR_SECRETS_PREFIX: `spur/${run}/channels/`,
  SPUR_SECRETS_KMS_KEY_ID: 'alias/spur-test',
  SPUR_SCHEDULE_GROUP: `spur-${run}`,
  SPUR_SCHEDULER_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/spur-test-scheduler`,
  SPUR_SES_SENDER: 'no-reply@spur.example',
  SPUR_OIDC_ISSUER: 'https://idp.example/pool',
  SPUR_OIDC_AUDIENCE: 'spur-api',
};

let set: AwsAdapterSet;

beforeAll(async () => {
  set = createAwsAdapters(env, {
    harness: {
      s3: { endpoint: inject('s3Endpoint'), credentials: inject('s3Credentials') },
      sqs: moto,
      dynamodb: { endpoint: inject('dynamoEndpoint'), credentials: moto.credentials },
      secretsmanager: moto,
      scheduler: moto,
      ses: moto,
      opensearch: { endpoint: inject('opensearchUrl'), credentials: moto.credentials },
    },
  });
  await bootstrapBucket(set.clients.s3, env.SPUR_S3_BUCKET ?? '');
  for (const queue of ['ingest', 'process', 'flush', 'deliver', 'large']) {
    await set.clients.sqs.send(new CreateQueueCommand({ QueueName: `spur-${run}-${queue}` }));
  }
  await bootstrapTrackingTable(set.clients.dynamo, env.SPUR_DYNAMODB_TABLE ?? '');
  await bootstrapSearchIndex(openSearchTransport(inject('opensearchUrl')), { replicas: 0 });
});
afterAll(() => set?.close());

describe('createAwsAdapters against the emulators (WP-604b)', () => {
  it('REQ-ARC-002 AC1 the blob store, queue, tracking, secrets and search ports work', async () => {
    await set.blobs.put(`t/${TENANT}/in/2026/12/25/f1`, new Uint8Array([1, 2]), {
      tenantId: TENANT,
      artifactId: 'a1',
      contentType: 'application/edi',
    });
    expect(await readAll(await set.blobs.get(`t/${TENANT}/in/2026/12/25/f1`))).toEqual(
      new Uint8Array([1, 2]),
    );
    await set.queue.send('deliver', [makeJob(1)]);
    await set.queue.send('large', [makeJob(2)]);
    expect(
      await set.tracking.getArtifact(TENANT, '0190a000-0000-7000-8000-0000000000a9'),
    ).toBeNull();
    await set.secrets.put('channel/acme/c1', { password: 'placeholder' });
    expect(await set.secrets.get('channel/acme/c1')).toEqual({ password: 'placeholder' });
    const window = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' };
    expect((await set.search.query(TENANT, window, { first: 10 })).items).toEqual([]);
  });

  it('Q-716 Q-703 a presigned console upload with tagging on succeeds and is tagged staging', async () => {
    const key = `t/${TENANT}/uploads/inbound/${randomUUID()}`;
    const meta = { filename: 'orders.edi', contentType: 'application/octet-stream' };
    const url = await set.blobs.presignPut(key, 300, meta);
    const response = await fetch(url, {
      method: 'PUT',
      headers: set.uploadHeaders(key, meta),
      body: 'UNA:+.? ',
    });
    expect(response.status).toBe(200);
    const tags = await set.clients.s3.send(
      new GetObjectTaggingCommand({ Bucket: env.SPUR_S3_BUCKET, Key: key }),
    );
    expect(tags.TagSet).toEqual([{ Key: 'spur-retention', Value: 'staging' }]);
  });
});
