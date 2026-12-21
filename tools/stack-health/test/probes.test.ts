import { afterEach, describe, expect, it } from 'vitest';
import { DLQ_MAX_RECEIVE_COUNT, JOB_QUEUES } from '../src/config.ts';
import { dynamodbProbe } from '../src/probes/dynamodb.ts';
import { EXPECTED_QUEUES, elasticmqProbe } from '../src/probes/elasticmq.ts';
import { oidcProbe } from '../src/probes/oidc.ts';
import { opensearchProbe } from '../src/probes/opensearch.ts';
import { checkDatabase, type Query } from '../src/probes/postgres.ts';
import { s3Probe } from '../src/probes/s3.ts';
import {
  bannerProbe,
  FTP_BANNER,
  IMAP_BANNER,
  readBanner,
  SMTP_BANNER,
  SSH_BANNER,
} from '../src/probes/tcp.ts';
import { clock, type Fake, fakeHttp, fakeTcp, json, testConfig } from './fakes.ts';

const fakes: Fake[] = [];
const track = <T extends Fake>(fake: T): T => {
  fakes.push(fake);
  return fake;
};
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});
const signal = (): AbortSignal => AbortSignal.timeout(5_000);

describe('banner probes', () => {
  const greeting = async (text: string) =>
    track(await fakeTcp((socket) => socket.write(text))).port;

  it('G0 SMTP, IMAP, SSH and FTP banners pass', async () => {
    const cases = [
      ['mailpit', '220 mailpit ESMTP Service ready\r\n', SMTP_BANNER],
      ['greenmail', '* OK IMAP4rev1 Server GreenMail ready\r\n', IMAP_BANNER],
      ['sftp', 'SSH-2.0-OpenSSH_10.0\r\n', SSH_BANNER],
      [
        'ftp',
        '220---------- Welcome to Pure-FTPd [privsep] [TLS] ----------\r\n220-You are user number 1\r\n',
        FTP_BANNER,
      ],
    ] as const;
    for (const [name, text, pattern] of cases) {
      const port = await greeting(text);
      await expect(
        bannerProbe(name, '127.0.0.1', port, pattern, name).check(signal()),
      ).resolves.toBeUndefined();
    }
  });

  it('G0 a wrong banner fails and names what it saw', async () => {
    const port = await greeting('HTTP/1.1 400 Bad Request\r\n');
    await expect(
      bannerProbe('sftp', '127.0.0.1', port, SSH_BANNER, 'SSH').check(signal()),
    ).rejects.toThrow('unexpected SSH banner: "HTTP/1.1 400 Bad Request"');
  });

  it('G0 a server that accepts and closes without a banner fails', async () => {
    const port = track(await fakeTcp((socket) => socket.end())).port;
    await expect(readBanner('127.0.0.1', port, signal())).rejects.toThrow(
      'connection closed before a banner line',
    );
  });

  it('G0 a silent server is abandoned when the signal fires', async () => {
    const port = track(await fakeTcp(() => undefined)).port;
    await expect(readBanner('127.0.0.1', port, AbortSignal.timeout(50))).rejects.toThrow('aborted');
    const aborted = AbortSignal.abort();
    await expect(readBanner('127.0.0.1', port, aborted)).rejects.toThrow('aborted');
  });

  it('G0 an oversized banner fails', async () => {
    const port = await greeting('x'.repeat(5000));
    await expect(readBanner('127.0.0.1', port, signal())).rejects.toThrow('banner too long');
  });

  it('G0 a closed port fails', async () => {
    const fake = await fakeTcp(() => undefined);
    await fake.close();
    await expect(readBanner('127.0.0.1', fake.port, signal())).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('dynamodb-local probe', () => {
  it('G0 sends a signed ListTables and accepts the table list', async () => {
    const fake = track(await fakeHttp((_req, res) => json(res, 200, { TableNames: [] })));
    await dynamodbProbe(testConfig({ dynamodb: fake.port }), clock).check(signal());
    const [req] = fake.requests;
    expect(req?.headers['x-amz-target']).toBe('DynamoDB_20120810.ListTables');
    expect(req?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=devonlytest\/\d{8}\/us-east-1\/dynamodb\//,
    );
  });

  it('G0 fails on an error status', async () => {
    const fake = track(await fakeHttp((_req, res) => json(res, 400, { message: 'bad key' })));
    await expect(
      dynamodbProbe(testConfig({ dynamodb: fake.port }), clock).check(signal()),
    ).rejects.toThrow(/HTTP 400/);
  });
});

describe('opensearch probe', () => {
  it('G0 accepts yellow and green, rejects red', async () => {
    let status = 'yellow';
    const fake = track(await fakeHttp((_req, res) => json(res, 200, { status })));
    const probe = opensearchProbe(testConfig({ opensearch: fake.port }));
    await probe.check(signal());
    status = 'green';
    await probe.check(signal());
    status = 'red';
    await expect(probe.check(signal())).rejects.toThrow('cluster status is red');
    expect(fake.requests[0]?.url).toBe('/_cluster/health');
  });
});

describe('mock-oauth2-server probe', () => {
  it('G0 reads the spur-local discovery document', async () => {
    let issuer = 'http://127.0.0.1/spur-local';
    const fake = track(
      await fakeHttp((_req, res) => json(res, 200, { issuer, jwks_uri: 'x', token_endpoint: 'y' })),
    );
    const probe = oidcProbe(testConfig({ oidc: fake.port }));
    await probe.check(signal());
    expect(fake.requests[0]?.url).toBe('/spur-local/.well-known/openid-configuration');
    issuer = 'http://127.0.0.1/default';
    await expect(probe.check(signal())).rejects.toThrow('is not spur-local');
  });
});

describe('elasticmq probe', () => {
  const setup = async (options: {
    queues?: string[];
    maxReceiveCount?: number;
    redrive?: boolean;
    target?: string;
  }) =>
    track(
      await fakeHttp((req, res) => {
        const target = req.headers['x-amz-target'];
        if (target === 'AmazonSQS.ListQueues') {
          const queues = options.queues ?? [...EXPECTED_QUEUES];
          json(res, 200, {
            QueueUrls: queues.map((q) => `http://localhost:9324/000000000000/${q}`),
          });
          return;
        }
        const { QueueUrl } = JSON.parse(req.body) as { QueueUrl: string };
        const name = QueueUrl.slice(QueueUrl.lastIndexOf('/') + 1);
        if (options.redrive === false) return json(res, 200, { Attributes: {} });
        json(res, 200, {
          Attributes: {
            RedrivePolicy: JSON.stringify({
              deadLetterTargetArn: `arn:aws:sqs:elasticmq:000000000000:${options.target ?? `${name}-dlq`}`,
              maxReceiveCount: options.maxReceiveCount ?? DLQ_MAX_RECEIVE_COUNT,
            }),
          },
        });
      }),
    );

  it('AC4 all eight queues exist and each job queue redrives to its DLQ after 5 receives', async () => {
    expect(EXPECTED_QUEUES).toHaveLength(8);
    const fake = await setup({});
    await elasticmqProbe(testConfig({ elasticmq: fake.port }), clock).check(signal());
    expect(
      fake.requests.filter((r) => r.headers['x-amz-target'] === 'AmazonSQS.GetQueueAttributes'),
    ).toHaveLength(JOB_QUEUES.length);
  });

  it('AC4 fails and names a missing queue', async () => {
    const fake = await setup({
      queues: EXPECTED_QUEUES.filter((q) => q !== 'spur-local-flush-dlq'),
    });
    await expect(
      elasticmqProbe(testConfig({ elasticmq: fake.port }), clock).check(signal()),
    ).rejects.toThrow('missing queues: spur-local-flush-dlq');
  });

  it('AC4 fails on a wrong maxReceiveCount, a wrong DLQ or no redrive policy', async () => {
    const wrongCount = await setup({ maxReceiveCount: 3 });
    await expect(
      elasticmqProbe(testConfig({ elasticmq: wrongCount.port }), clock).check(signal()),
    ).rejects.toThrow('spur-local-ingest maxReceiveCount is 3, expected 5');
    const wrongTarget = await setup({ target: 'other-dlq' });
    await expect(
      elasticmqProbe(testConfig({ elasticmq: wrongTarget.port }), clock).check(signal()),
    ).rejects.toThrow('not spur-local-ingest-dlq');
    const none = await setup({ redrive: false });
    await expect(
      elasticmqProbe(testConfig({ elasticmq: none.port }), clock).check(signal()),
    ).rejects.toThrow('spur-local-ingest has no redrive policy');
  });
});

describe('s3 probe', () => {
  interface S3Options {
    buckets?: string[];
    ignoreRange?: boolean;
    dropMetadata?: boolean;
  }
  const setup = async (options: S3Options = {}) => {
    const objects = new Map<string, { body: string; meta?: string }>();
    return track(
      await fakeHttp((req, res) => {
        const url = new URL(req.url, 'http://x');
        const signedByHeader = typeof req.headers.authorization === 'string';
        const presigned = url.searchParams.has('X-Amz-Signature');
        if (!signedByHeader && !presigned) {
          res.writeHead(403).end();
          return;
        }
        if (url.pathname === '/') {
          const names = (options.buckets ?? ['spur-local-payloads']).map(
            (b) => `<Bucket><Name>${b}</Name></Bucket>`,
          );
          res
            .writeHead(200, { 'content-type': 'application/xml' })
            .end(
              `<ListAllMyBucketsResult><Buckets>${names.join('')}</Buckets></ListAllMyBucketsResult>`,
            );
          return;
        }
        const key = url.pathname;
        if (req.method === 'PUT') {
          const meta = req.headers['x-amz-meta-spur-probe'];
          objects.set(key, {
            body: req.body,
            ...(typeof meta === 'string' && !options.dropMetadata ? { meta } : {}),
          });
          res.writeHead(200).end();
          return;
        }
        const object = objects.get(key);
        if (!object) {
          res.writeHead(404).end();
          return;
        }
        if (req.method === 'DELETE') {
          objects.delete(key);
          res.writeHead(204).end();
          return;
        }
        const headers: Record<string, string> = object.meta
          ? { 'x-amz-meta-spur-probe': object.meta }
          : {};
        if (req.method === 'HEAD') {
          res.writeHead(200, headers).end();
          return;
        }
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
        if (range && !options.ignoreRange) {
          const [start, end] = [Number(range[1]), Number(range[2])];
          res.writeHead(206, headers).end(object.body.slice(start, end + 1));
          return;
        }
        res.writeHead(200, headers).end(object.body);
      }),
    );
  };

  it('AC7 presigned PUT, presigned GET, ranged GET and user metadata work', async () => {
    const fake = await setup();
    await s3Probe(testConfig({ s3: fake.port }), clock).check(signal());
    const methods = fake.requests.map((r) => `${r.method} ${new URL(r.url, 'http://x').pathname}`);
    expect(methods).toEqual([
      'GET /',
      'PUT /spur-local-payloads/stack-health/presign-probe.txt',
      'GET /spur-local-payloads/stack-health/presign-probe.txt',
      'GET /spur-local-payloads/stack-health/presign-probe.txt',
      'PUT /spur-local-payloads/stack-health/metadata-probe.txt',
      'HEAD /spur-local-payloads/stack-health/metadata-probe.txt',
      'DELETE /spur-local-payloads/stack-health/presign-probe.txt',
      'DELETE /spur-local-payloads/stack-health/metadata-probe.txt',
    ]);
    const put = new URL(fake.requests[1]?.url ?? '', 'http://x');
    expect(put.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(put.searchParams.get('X-Amz-Date')).toBe('20261221T000000Z');
  });

  it('AC7 fails when the bucket is missing', async () => {
    const fake = await setup({ buckets: ['other'] });
    await expect(s3Probe(testConfig({ s3: fake.port }), clock).check(signal())).rejects.toThrow(
      'bucket spur-local-payloads is not listed',
    );
  });

  it('AC7 fails when ranged GET returns the whole object', async () => {
    const fake = await setup({ ignoreRange: true });
    await expect(s3Probe(testConfig({ s3: fake.port }), clock).check(signal())).rejects.toThrow(
      'ranged GET returned HTTP 200',
    );
  });

  it('AC7 fails when user metadata is not stored', async () => {
    const fake = await setup({ dropMetadata: true });
    await expect(s3Probe(testConfig({ s3: fake.port }), clock).check(signal())).rejects.toThrow(
      'user metadata was not stored',
    );
  });
});

describe('postgres checks', () => {
  const fakeQuery =
    (
      overrides: {
        bypass?: boolean;
        superuser?: boolean;
        owner?: string;
        noRole?: boolean;
        noDb?: boolean;
        one?: number;
      } = {},
    ): Query =>
    async (sql) => {
      if (sql.startsWith('select 1')) return [{ one: overrides.one ?? 1 }];
      if (sql.includes('pg_roles')) {
        return overrides.noRole
          ? []
          : [{ rolbypassrls: overrides.bypass ?? false, rolsuper: overrides.superuser ?? false }];
      }
      return overrides.noDb ? [] : [{ owner: overrides.owner ?? 'spur_owner' }];
    };

  it('AC5 REQ-DB-001 spur_app cannot bypass RLS and does not own the database', async () => {
    await expect(checkDatabase(fakeQuery(), 'spur_app', 'spur')).resolves.toBeUndefined();
  });

  it('AC5 fails when spur_app can bypass RLS, is a superuser or owns the database', async () => {
    await expect(checkDatabase(fakeQuery({ bypass: true }), 'spur_app', 'spur')).rejects.toThrow(
      'role spur_app can bypass RLS',
    );
    await expect(checkDatabase(fakeQuery({ superuser: true }), 'spur_app', 'spur')).rejects.toThrow(
      'superuser',
    );
    await expect(
      checkDatabase(fakeQuery({ owner: 'spur_app' }), 'spur_app', 'spur'),
    ).rejects.toThrow('role spur_app owns database spur');
    await expect(
      checkDatabase(fakeQuery({ owner: 'postgres' }), 'spur_app', 'spur'),
    ).rejects.toThrow('owned by postgres, not spur_owner');
    await expect(checkDatabase(fakeQuery({ noRole: true }), 'spur_app', 'spur')).rejects.toThrow(
      'does not exist',
    );
    await expect(checkDatabase(fakeQuery({ noDb: true }), 'spur_app', 'spur')).rejects.toThrow(
      'database spur does not exist',
    );
    await expect(checkDatabase(fakeQuery({ one: 2 }), 'spur_app', 'spur')).rejects.toThrow(
      'select 1',
    );
  });
});
