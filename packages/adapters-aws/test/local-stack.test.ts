import { createServer, type Server, type Socket } from 'node:net';
import { CreateBucketCommand, HeadBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { SystemClock } from '@spur/adapters-local';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bootstrapBucket,
  bootstrapQueues,
  createDocumentClient,
  createDynamoTrackingStore,
  createLocalDynamoClient,
  createLocalStackAdapters,
  localQueueUrls,
  parseLocalStackEnv,
} from '../src/index.ts';

const awsError = (name: string, status: number) =>
  Object.assign(new Error('echo'), { name, $metadata: { httpStatusCode: status } });

function fake<T>(respond: (command: unknown) => unknown): { client: T; sent: unknown[] } {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { client: client as T, sent };
}

describe('local stack environment', () => {
  it('REQ-CON-003 defaults match docker/compose.yaml', () => {
    const env = parseLocalStackEnv({});
    expect(env).toMatchObject({
      SPUR_AWS_REGION: 'us-east-1',
      SPUR_S3_ENDPOINT: 'http://127.0.0.1:7070',
      SPUR_S3_BUCKET: 'spur-local-payloads',
      SPUR_S3_FORCE_PATH_STYLE: true,
      SPUR_DYNAMODB_ENDPOINT: 'http://127.0.0.1:8000',
      SPUR_OPENSEARCH_URL: 'http://127.0.0.1:9200',
    });
    expect(localQueueUrls(env)).toEqual({
      ingest: 'http://127.0.0.1:9324/000000000000/spur-local-ingest',
      process: 'http://127.0.0.1:9324/000000000000/spur-local-process',
      flush: 'http://127.0.0.1:9324/000000000000/spur-local-flush',
      deliver: 'http://127.0.0.1:9324/000000000000/spur-local-deliver',
      large: 'http://127.0.0.1:9324/000000000000/spur-local-large',
      webhook: 'http://127.0.0.1:9324/000000000000/spur-local-webhook',
    });
    const custom = parseLocalStackEnv({ SPUR_SQS_FLUSH_URL: 'http://q/1/f' });
    expect(localQueueUrls(custom).flush).toBe('http://q/1/f');
    // CR-044: the compose stack's `large` queue unless SPUR_SQS_LARGE_URL names another.
    expect(localQueueUrls(parseLocalStackEnv({ SPUR_SQS_LARGE_URL: 'http://q/1/l' })).large).toBe(
      'http://q/1/l',
    );
    expect(parseLocalStackEnv({ SPUR_S3_FORCE_PATH_STYLE: 'false' })).toMatchObject({
      SPUR_S3_FORCE_PATH_STYLE: false,
    });
  });

  it('REQ-CON-003 invalid values fail naming the variable, never its value', () => {
    expect(() => parseLocalStackEnv({ SPUR_S3_ENDPOINT: 'hunter2' })).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringMatching(/^(?!.*hunter2).*SPUR_S3_ENDPOINT/),
      }),
    );
    // Two attempts of a longer timeout could pass the 10 s host-read bound (Q-248).
    expect(() => parseLocalStackEnv({ SPUR_DYNAMODB_TIMEOUT_MS: '4501' })).toThrow(
      /SPUR_DYNAMODB_TIMEOUT_MS/,
    );
  });
});

describe('local stack bootstrap', () => {
  it('REQ-ARC-002 creates a missing bucket and tolerates a race', async () => {
    const missing = (create: unknown) =>
      fake<S3Client>((c) => (c instanceof HeadBucketCommand ? awsError('NotFound', 404) : create));
    const created = missing({});
    expect(await bootstrapBucket(created.client, 'b')).toBe(true);
    expect(created.sent[1]).toBeInstanceOf(CreateBucketCommand);
    const raced = missing(awsError('BucketAlreadyOwnedByYou', 409));
    expect(await bootstrapBucket(raced.client, 'b')).toBe(false);
    await expect(bootstrapBucket(missing(awsError('X', 500)).client, 'b')).rejects.toThrow();
    await expect(
      bootstrapBucket(fake<S3Client>(() => awsError('Forbidden', 403)).client, 'b'),
    ).rejects.toThrow();
  });

  it('section 4 creates a missing queue with its DLQ and maxReceiveCount 5', async () => {
    const urls = localQueueUrls(parseLocalStackEnv({}));
    const { client, sent } = fake<SQSClient>((c) => {
      if (c instanceof GetQueueUrlCommand) {
        return c.input.QueueName === 'spur-local-flush' ? awsError('QueueDoesNotExist', 400) : {};
      }
      if (c instanceof GetQueueAttributesCommand) return { Attributes: { QueueArn: 'arn:dlq' } };
      return { QueueUrl: 'http://dlq' };
    });
    expect(await bootstrapQueues(client, urls)).toEqual(['spur-local-flush']);
    const creates = sent.filter((c) => c instanceof CreateQueueCommand).map((c) => c.input);
    expect(creates[0]).toEqual({ QueueName: 'spur-local-flush-dlq' });
    expect(creates[1]?.QueueName).toBe('spur-local-flush');
    expect(JSON.parse(creates[1]?.Attributes?.RedrivePolicy ?? '')).toEqual({
      deadLetterTargetArn: 'arn:dlq',
      maxReceiveCount: 5,
    });
    // A chaos test's own stack (SPEC-Q-874).
    sent.length = 0;
    await bootstrapQueues(client, urls, { maxReceiveCount: 15 });
    const chaos = sent.filter((c) => c instanceof CreateQueueCommand).map((c) => c.input);
    expect(JSON.parse(chaos[1]?.Attributes?.RedrivePolicy ?? '').maxReceiveCount).toBe(15);
    await expect(
      bootstrapQueues(fake<SQSClient>(() => awsError('AccessDenied', 403)).client, urls),
    ).rejects.toThrow();
  });
});

describe('a service that accepts connections and never answers', () => {
  let server: Server;
  let endpoint: string;
  const sockets = new Set<Socket>();

  beforeEach(async () => {
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise((resolve) => server.close(resolve));
  });

  it('Q-248 AC6 a hung DynamoDB request rejects after the configured timeout', async () => {
    const env = parseLocalStackEnv({
      SPUR_DYNAMODB_ENDPOINT: endpoint,
      SPUR_DYNAMODB_TIMEOUT_MS: '300',
    });
    const client = createLocalDynamoClient(env);
    const store = createDynamoTrackingStore({
      tableName: 't1',
      client: createDocumentClient(client),
      clock: new SystemClock(),
    });
    const before = performance.now();
    await expect(
      store.getArtifact(
        '0190a000-0000-7000-8000-000000000001',
        '0190a000-0000-7000-8000-0000000000a1',
      ),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    const elapsed = performance.now() - before;
    client.destroy();
    // Two attempts of 300 ms plus the SDK's backoff.
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(3_000);
  });

  it('REQ-ARC-002 AC5 start gives up on hung services and names each one', async () => {
    const start = createLocalStackAdapters(
      {
        SPUR_DYNAMODB_ENDPOINT: endpoint,
        SPUR_S3_ENDPOINT: endpoint,
        SPUR_SQS_ENDPOINT: endpoint,
        SPUR_OPENSEARCH_URL: endpoint,
      },
      { startTimeoutMs: 200 },
    );
    await expect(start).rejects.toMatchObject({
      code: 'INTERNAL',
      message: expect.stringMatching(/DynamoDB Local at .*S3 at .*SQS .*OpenSearch at /),
    });
  });
});
