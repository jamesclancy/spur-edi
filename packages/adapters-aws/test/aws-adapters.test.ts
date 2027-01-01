import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { presignPutHeaders } from '@spur/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  awsAdapterEnvSchema,
  createAwsAdapters,
  deploymentBucketsOf,
  parseAwsAdapterEnv,
  parseAwsChannelEnv,
  uploadHeadersFor,
} from '../src/index.ts';

// WP-604b deliverable 1: the `aws` adapter set from one validated environment. Every SDK client
// constructor is wrapped so the test sees the exact config each client was built with; nothing
// here sends a request to AWS.

const built = vi.hoisted(() => [] as { client: string; config: Record<string, unknown> }[]);

function record(name: string, actual: Record<string, unknown>) {
  const Real = actual[name] as new (config: Record<string, unknown>) => unknown;
  function Recorded(config: Record<string, unknown>) {
    built.push({ client: name, config });
    return new Real(config);
  }
  // `instanceof` still recognises the real clients (createDocumentClient checks it).
  Recorded.prototype = Real.prototype;
  return Recorded;
}

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, S3Client: record('S3Client', actual) };
});
vi.mock('@aws-sdk/client-sqs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, SQSClient: record('SQSClient', actual) };
});
vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DynamoDBClient: record('DynamoDBClient', actual) };
});
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, SecretsManagerClient: record('SecretsManagerClient', actual) };
});
vi.mock('@aws-sdk/client-scheduler', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, SchedulerClient: record('SchedulerClient', actual) };
});
vi.mock('@aws-sdk/client-sesv2', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, SESv2Client: record('SESv2Client', actual) };
});

const ACCOUNT = '123456789012';
const QUEUE = `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/spur-test`;

/** A complete `aws` environment; the values are placeholders, not secrets. */
export const AWS_ENV: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'eu-west-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_DEPLOYMENT_BUCKETS: 'spur-test-as2, spur-test-logs',
  SPUR_SQS_INGEST_URL: `${QUEUE}-ingest`,
  SPUR_SQS_PROCESS_URL: `${QUEUE}-process`,
  SPUR_SQS_FLUSH_URL: `${QUEUE}-flush`,
  SPUR_SQS_DELIVER_URL: `${QUEUE}-deliver`,
  SPUR_SQS_INGEST_ARN: `arn:aws:sqs:eu-west-1:${ACCOUNT}:spur-test-ingest`,
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search-spur-test.eu-west-1.es.amazonaws.com',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_SECRETS_KMS_KEY_ID: 'alias/spur-test',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/spur-test-scheduler`,
  SPUR_SES_SENDER: 'no-reply@spur.example',
  SPUR_OIDC_ISSUER: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_test',
  SPUR_OIDC_AUDIENCE: 'spur-api-client',
};

function thrown(run: () => unknown): { code?: string; message: string; details?: unknown } {
  try {
    run();
  } catch (error) {
    return error as { code?: string; message: string; details?: unknown };
  }
  throw new Error('did not throw');
}

describe('awsAdapterEnvSchema (WP-604b deliverable 1)', () => {
  it('REQ-ARC-002 REQ-CON-003 AC1 parses a complete environment with tagging on by default', () => {
    const env = parseAwsAdapterEnv(AWS_ENV);
    expect(env.SPUR_S3_RETENTION_TAGS).toBe(true);
    expect(env.SPUR_SQS_WAIT_SECONDS).toBe(20);
    expect(env.SPUR_CHANNEL_ALLOWED_NETWORKS).toEqual([]);
    expect(deploymentBucketsOf(env)).toEqual([
      'spur-test-payloads',
      'spur-test-as2',
      'spur-test-logs',
    ]);
    expect(Object.keys(awsAdapterEnvSchema.shape)).not.toContain('SPUR_S3_ENDPOINT');
  });

  it('REQ-CON-003 AC1 a missing or malformed variable is CONFIG_INVALID listing paths, never values', () => {
    const secretLooking = 'not-a-url-but-a-Pa55word';
    const { SPUR_DYNAMODB_TABLE: _, ...missing } = AWS_ENV;
    const error = thrown(() =>
      parseAwsAdapterEnv({ ...missing, SPUR_OPENSEARCH_URL: secretLooking }),
    );
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toContain('SPUR_DYNAMODB_TABLE');
    expect(error.message).toContain('SPUR_OPENSEARCH_URL');
    expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(secretLooking);
  });

  it('REQ-SEC-004 AC1 the OpenSearch, queue and OIDC URLs must be https', () => {
    const error = thrown(() =>
      parseAwsAdapterEnv({
        ...AWS_ENV,
        SPUR_OPENSEARCH_URL: 'http://search.example',
        SPUR_OIDC_ISSUER: 'http://idp.example',
        SPUR_SQS_DELIVER_URL: 'http://sqs.example/q',
      }),
    );
    expect(error.code).toBe('CONFIG_INVALID');
    for (const name of ['SPUR_OPENSEARCH_URL', 'SPUR_OIDC_ISSUER', 'SPUR_SQS_DELIVER_URL']) {
      expect(error.message).toContain(name);
    }
  });

  it('CR-044 Q-800 SPUR_SQS_LARGE_URL is optional, and https when set', () => {
    expect(parseAwsAdapterEnv(AWS_ENV).SPUR_SQS_LARGE_URL).toBeUndefined();
    const large = `${AWS_ENV.SPUR_SQS_DELIVER_URL}-large`;
    expect(parseAwsAdapterEnv({ ...AWS_ENV, SPUR_SQS_LARGE_URL: large }).SPUR_SQS_LARGE_URL).toBe(
      large,
    );
    const error = thrown(() =>
      parseAwsAdapterEnv({ ...AWS_ENV, SPUR_SQS_LARGE_URL: 'http://sqs.example/q' }),
    );
    expect(error.message).toContain('SPUR_SQS_LARGE_URL');
  });

  it.each([
    'SPUR_AWS_ACCESS_KEY_ID',
    'SPUR_AWS_SECRET_ACCESS_KEY',
    'SPUR_S3_ENDPOINT',
    'SPUR_SQS_ENDPOINT',
    'SPUR_DYNAMODB_ENDPOINT',
    'SPUR_S3_FORCE_PATH_STYLE',
    // The SDK's own endpoint variables, read by every client without an explicit endpoint.
    'AWS_ENDPOINT_URL',
    'AWS_ENDPOINT_URL_S3',
    'AWS_ENDPOINT_URL_SECRETS_MANAGER',
    'AWS_ENDPOINT_URL_LAMBDA',
  ])(
    'section 4 AC2 %s, an endpoint or key override, is refused under aws without its value',
    (name) => {
      const value = 'http://override-value-0042.example';
      for (const parse of [parseAwsAdapterEnv, parseAwsChannelEnv]) {
        const error = thrown(() => parse({ ...AWS_ENV, [name]: value }));
        expect(error.code).toBe('CONFIG_INVALID');
        expect(error.message).toContain(name);
        expect(JSON.stringify({ m: error.message, d: error.details })).not.toContain(value);
      }
    },
  );

  it('section 4 AC2 with AWS_ENDPOINT_URL set no set is built and no request is redirected', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const saved = process.env.AWS_ENDPOINT_URL;
    process.env.AWS_ENDPOINT_URL = endpoint;
    built.length = 0;
    try {
      const error = thrown(() => createAwsAdapters({ ...AWS_ENV, AWS_ENDPOINT_URL: endpoint }));
      expect(error.code).toBe('CONFIG_INVALID');
      expect(error.message).not.toContain(endpoint);
      expect(built).toEqual([]);
      expect(requests).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.AWS_ENDPOINT_URL;
      else process.env.AWS_ENDPOINT_URL = saved;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('REQ-SEC-012 P6 note 6 SPUR_CHANNEL_ALLOWED_NETWORKS parses as the API parses it', () => {
    const env = parseAwsAdapterEnv({
      ...AWS_ENV,
      SPUR_CHANNEL_ALLOWED_NETWORKS: ' 10.20.0.0/16, fd00:1::/32 ,',
    });
    expect(env.SPUR_CHANNEL_ALLOWED_NETWORKS).toEqual(['10.20.0.0/16', 'fd00:1::/32']);
    const error = thrown(() =>
      parseAwsAdapterEnv({ ...AWS_ENV, SPUR_CHANNEL_ALLOWED_NETWORKS: '10.20.0.1/16' }),
    );
    expect(error.message).toContain('SPUR_CHANNEL_ALLOWED_NETWORKS');
    expect(error.message).not.toContain('10.20.0.1/16');
  });

  it('WP-844 AC6 SPUR_TRANSFER_ENABLED is a boolean, false when unset, in both environments', () => {
    expect(parseAwsAdapterEnv(AWS_ENV).SPUR_TRANSFER_ENABLED).toBe(false);
    expect(parseAwsChannelEnv(AWS_ENV).SPUR_TRANSFER_ENABLED).toBe(false);
    const on = { ...AWS_ENV, SPUR_TRANSFER_ENABLED: 'true' };
    expect(parseAwsAdapterEnv(on).SPUR_TRANSFER_ENABLED).toBe(true);
    expect(parseAwsChannelEnv(on).SPUR_TRANSFER_ENABLED).toBe(true);
    expect(
      parseAwsAdapterEnv({ ...AWS_ENV, SPUR_TRANSFER_ENABLED: 'false' }).SPUR_TRANSFER_ENABLED,
    ).toBe(false);
    const error = thrown(() => parseAwsAdapterEnv({ ...AWS_ENV, SPUR_TRANSFER_ENABLED: 'maybe' }));
    expect(error.message).toContain('SPUR_TRANSFER_ENABLED');
  });
});

describe('createAwsAdapters (WP-604b deliverable 1)', () => {
  it('REQ-ARC-002 AC1 returns every port of AdapterSet', () => {
    const set = createAwsAdapters(AWS_ENV);
    try {
      for (const port of [
        'blobs',
        'queue',
        'consumer',
        'tracking',
        'search',
        'configSnapshots',
        'schedules',
        'secrets',
        'clock',
        'mailer',
        'tokens',
        'scripts',
      ]) {
        expect(set, port).toHaveProperty(port);
        expect((set as unknown as Record<string, unknown>)[port], port).toBeTruthy();
      }
      expect(set.deploymentBuckets).toEqual(deploymentBucketsOf(parseAwsAdapterEnv(AWS_ENV)));
    } finally {
      set.close();
    }
  });

  it('REQ-ARC-002 REQ-CON-003 AC1 an invalid environment builds nothing and throws CONFIG_INVALID', () => {
    built.length = 0;
    const error = thrown(() => createAwsAdapters({ ...AWS_ENV, SPUR_SES_SENDER: 'nobody' }));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toContain('SPUR_SES_SENDER');
    expect(built).toEqual([]);
  });

  it('section 4 AC2 no client is built with an endpoint override or static credentials', () => {
    built.length = 0;
    const set = createAwsAdapters(AWS_ENV);
    set.close();
    expect(built.map((b) => b.client).sort()).toEqual([
      'DynamoDBClient',
      'S3Client',
      'SESv2Client',
      'SQSClient',
      'SchedulerClient',
      'SecretsManagerClient',
    ]);
    for (const { client, config } of built) {
      expect(config, client).not.toHaveProperty('endpoint');
      expect(config, client).not.toHaveProperty('credentials');
      expect(config, client).not.toHaveProperty('forcePathStyle');
      expect(config.region, client).toBe('eu-west-1');
    }
  });

  it('Q-703 WP-604 AC3 the S3 blob store tags each put with its retention class', async () => {
    const set = createAwsAdapters(AWS_ENV);
    const sent: unknown[] = [];
    vi.spyOn(set.clients.s3, 'send').mockImplementation(async (command: unknown) => {
      sent.push(command);
      return {};
    });
    try {
      await set.blobs.put('t/a/in/2026/12/25/f1', new Uint8Array([1]), {
        tenantId: '0190a000-0000-7000-8000-000000000001',
        artifactId: 'a1',
        contentType: 'application/edi',
      });
      const put = sent.find((c) => c instanceof PutObjectCommand) as PutObjectCommand;
      expect(put.input).toMatchObject({
        Bucket: 'spur-test-payloads',
        Tagging: 'spur-retention=payload',
      });
    } finally {
      set.close();
    }
  });

  it('Q-703 AC3 SPUR_S3_RETENTION_TAGS=false turns tagging off', async () => {
    const set = createAwsAdapters({ ...AWS_ENV, SPUR_S3_RETENTION_TAGS: 'false' });
    const sent: PutObjectCommand[] = [];
    vi.spyOn(set.clients.s3, 'send').mockImplementation(async (command: unknown) => {
      sent.push(command as PutObjectCommand);
      return {};
    });
    try {
      await set.blobs.put('t/a/in/f2', new Uint8Array([1]), {
        tenantId: '0190a000-0000-7000-8000-000000000001',
        artifactId: 'a2',
        contentType: 'application/edi',
      });
      expect(sent[0]?.input.Tagging).toBeUndefined();
    } finally {
      set.close();
    }
  });
});

describe('the aws search index signs its requests (WP-604b AC3)', () => {
  let server: Server;
  let node: string;
  const received: IncomingHttpHeaders[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      received.push(req.headers);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"hits":{"hits":[]}}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    node = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('ADR-005 Q-703 AC3 a search request from the set carries a SigV4 header for es', async () => {
    // The harness points the client at a local recorder; the schema has no endpoint variable.
    const set = createAwsAdapters(AWS_ENV, {
      harness: {
        opensearch: {
          endpoint: node,
          credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'placeholder-secret' },
        },
      },
    });
    try {
      await set.search
        .query(
          '0190a000-0000-7000-8000-000000000001',
          { from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
          { first: 1 },
        )
        .catch(() => undefined);
      expect(received.length).toBeGreaterThan(0);
      expect(received[0]?.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/es\/aws4_request/,
      );
    } finally {
      set.close();
    }
  });
});

describe('Q-716 the headers of a presigned upload under aws', () => {
  const meta = { filename: 'orders.edi', contentType: 'application/octet-stream' };

  it('Q-716 Q-703 with tagging on a staging upload also sends the staging tag header', () => {
    const set = createAwsAdapters(AWS_ENV);
    try {
      const key = 't/0190a000-0000-7000-8000-000000000001/uploads/inbound/u1';
      expect(set.uploadHeaders(key, meta)).toEqual({
        ...presignPutHeaders(meta),
        'x-amz-tagging': 'spur-retention=staging',
      });
    } finally {
      set.close();
    }
  });

  it('Q-716 with tagging off the headers are exactly presignPutHeaders', () => {
    expect(uploadHeadersFor(false)('t/a/uploads/inbound/u1', meta)).toEqual(
      presignPutHeaders(meta),
    );
  });
});
