import { randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import {
  createChannelRegistry,
  createChannelStateStore,
  createS3InboundAdapter,
  createS3OutboundAdapter,
  parseS3Event,
  pollChannel,
  receiveS3Object,
} from '@spur/channels';
import {
  CONTRACT_BYTES,
  createReferenceSink,
  createStaticSecretStore,
  describeInboundChannel,
  describeOutboundChannel,
  type MemoryS3Operation,
  readAll,
  recordS3Operations,
  s3OperationsAsRenames,
} from '@spur/channels/testing';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterAll, describe, expect, inject, it, vi } from 'vitest';
import { createAwsS3ClientFactory } from '../src/index.ts';

// WP-402 AC1, AC2, AC3, AC6 and AC7 against the local S3-compatible server pinned in
// docker/compose.yaml (Testcontainers, random host port). Each harness uses its own bucket.

const endpoint = inject('s3Endpoint');
const credentials = inject('s3Credentials');
const secrets = { ...credentials };
const wrongSecrets = {
  accessKeyId: credentials.accessKeyId,
  secretAccessKey: 'not-the-secret-key',
};
const admin = new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials });
const factory = createAwsS3ClientFactory({ maxAttempts: 1, connectionTimeoutMs: 2_000 });

afterAll(() => {
  factory.destroy();
  admin.destroy();
});

const TENANT = '0190a8f0-0000-7000-8000-000000000001';
const CHANNEL_ID = '0190a8f0-0000-7000-8000-0000000000c1';

async function newBucket(): Promise<string> {
  const bucket = `spur-ch-${randomUUID()}`;
  await admin.send(new CreateBucketCommand({ Bucket: bucket }));
  return bucket;
}

async function putObject(bucket: string, key: string, bytes: Uint8Array): Promise<void> {
  await admin.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes }));
}

async function readObject(bucket: string, key: string): Promise<Uint8Array | undefined> {
  try {
    const out = await admin.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return out.Body === undefined
      ? undefined
      : new Uint8Array(await out.Body.transformToByteArray());
  } catch {
    return undefined;
  }
}

/** Names directly under `prefix`. */
async function names(bucket: string, prefix: string): Promise<string[]> {
  const out = await admin.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, Delimiter: '/' }),
  );
  return (out.Contents ?? []).map((o) => (o.Key ?? '').slice(prefix.length)).sort();
}

/** An endpoint on a port nothing listens on. */
async function closedEndpoint(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

/** A TCP proxy to the S3 server that reports the bytes and state of each client connection. */
async function startProxy() {
  const target = new URL(endpoint);
  const connections: { bytes: number; closed: boolean }[] = [];
  const server = createServer((client) => {
    const connection = { bytes: 0, closed: false };
    connections.push(connection);
    const upstream = connect(Number(target.port), target.hostname);
    client.on('data', (chunk) => {
      connection.bytes += chunk.length;
    });
    client.on('close', () => {
      connection.closed = true;
      upstream.destroy();
    });
    upstream.on('close', () => client.destroy());
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    connections,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Object times are the server's; the clock sits a minute ahead so minAgeSeconds 0 sees them as old. */
const nearNow = () => new TestClock(new Date(Date.now() + 60_000));

const adapterOptions = { clientFactory: factory, allowEndpointOverride: true };

describeInboundChannel('s3 (local S3-compatible server)', async () => {
  const bucket = await newBucket();
  const clock = nearNow();
  return {
    adapter: createS3InboundAdapter(adapterOptions),
    settings: { bucket, prefix: 'in/', endpoint },
    secrets,
    wrongSecrets,
    unreachableSettings: { bucket, endpoint: await closedEndpoint() },
    moveTo: 'in/done',
    remote: {
      put: (name, bytes) => putObject(bucket, `in/${name}`, bytes),
      append: async (name, bytes) => {
        const old = (await readObject(bucket, `in/${name}`)) ?? new Uint8Array();
        await putObject(bucket, `in/${name}`, Buffer.concat([old, bytes]));
      },
      names: () => names(bucket, 'in/'),
      movedNames: () => names(bucket, 'in/done/'),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});

describeOutboundChannel('s3 (local S3-compatible server)', async () => {
  const bucket = await newBucket();
  const log: MemoryS3Operation[] = [];
  return {
    adapter: createS3OutboundAdapter({
      ...adapterOptions,
      clientFactory: recordS3Operations(factory, log),
    }),
    settings: { bucket, keyPrefix: 'out/', endpoint },
    secrets,
    wrongSecrets,
    unreachableSettings: { bucket, endpoint: await closedEndpoint() },
    remote: {
      put: (name, bytes) => putObject(bucket, `out/${name}`, bytes),
      read: (name) => readObject(bucket, `out/${name}`),
      names: () => names(bucket, 'out/'),
      operations: async () => s3OperationsAsRenames(log, 'out/'),
    },
    clock: nearNow(),
  };
});

describe('s3 channel against the local S3-compatible server (WP-402)', () => {
  it('REQ-CH-002 poll path: received once with byte-exact content; post-action only after the sink resolves', async () => {
    const bucket = await newBucket();
    await putObject(bucket, 'in/ORDERS_1.edi', CONTRACT_BYTES);
    const clock = nearNow();
    const tracking = createMemoryTrackingStore({ clock });
    const blobs = new MemoryBlobStore({ clock });
    const sink = createReferenceSink({ blobs, tracking, clock });
    const presentDuringReceive: string[][] = [];
    const receive = sink.receive.bind(sink);
    sink.receive = async (...args) => {
      const result = await receive(...args);
      presentDuringReceive.push(await names(bucket, 'in/'));
      return result;
    };
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registry.registerInbound(createS3InboundAdapter(adapterOptions));
    const channel: CompiledChannel = {
      id: CHANNEL_ID,
      code: 'drop',
      name: 'Partner drop',
      direction: 'in',
      type: 's3',
      settings: { bucket, prefix: 'in', endpoint, minAgeSeconds: 0, postAction: 'delete' },
      secretRef: 'channel/s3',
      timezone: 'UTC',
      archive: false,
    };
    const deps = {
      tenantId: TENANT,
      registry,
      secrets: createStaticSecretStore({ 'channel/s3': secrets }),
      state: createChannelStateStore(tracking, clock, TENANT),
      sink,
      clock,
      logger: { info() {}, warn() {}, error() {} },
    };
    const first = await pollChannel(channel, {
      ...deps,
      runId: '0190a8f0-0000-7000-8000-0000000000f1',
    });
    const second = await pollChannel(channel, {
      ...deps,
      runId: '0190a8f0-0000-7000-8000-0000000000f2',
    });
    expect(first).toMatchObject({ received: 1, failed: 0 });
    expect(second).toMatchObject({ received: 0 });
    expect(sink.received).toHaveLength(1);
    expect(await readAll(await blobs.get(sink.received[0]?.blobKey ?? ''))).toEqual(CONTRACT_BYTES);
    expect(presentDuringReceive).toEqual([['ORDERS_1.edi']]);
    expect(await names(bucket, 'in/')).toEqual([]);
  });

  it('REQ-CH-002 event path: a pushed inbox object is received exactly once through the sink', async () => {
    const bucket = await newBucket();
    const key = `t/${TENANT}/inbox/${CHANNEL_ID}/ORDERS 2.edi`;
    await putObject(bucket, key, CONTRACT_BYTES);
    await putObject(bucket, `t/${TENANT}/inbox/${CHANNEL_ID}/other.edi`, CONTRACT_BYTES);
    const clock = nearNow();
    const blobs = new MemoryBlobStore({ clock });
    const sink = createReferenceSink({
      blobs,
      tracking: createMemoryTrackingStore({ clock }),
      clock,
    });
    const event = {
      Records: [
        {
          eventSource: 'aws:s3',
          eventName: 'ObjectCreated:Put',
          s3: {
            bucket: { name: bucket },
            object: {
              key: encodeURIComponent(key).replace(/%2F/g, '/').replace(/%20/g, '+'),
              size: 512,
            },
          },
        },
      ],
    };
    const [parsed] = parseS3Event(event);
    if (parsed === undefined) throw new Error('no record');
    await receiveS3Object(parsed, {
      client: factory({ region: 'us-east-1', endpoint, forcePathStyle: true, credentials }),
      sink,
      channel: {
        id: CHANNEL_ID,
        code: 'push',
        name: 'Push',
        direction: 'in',
        type: 's3',
        settings: { bucket },
        timezone: 'UTC',
        archive: false,
      },
      runId: '0190a8f0-0000-7000-8000-0000000000f3',
    });
    expect(sink.received.map((r) => r.filename)).toEqual(['ORDERS 2.edi']);
    expect(await readAll(await blobs.get(sink.received[0]?.blobKey ?? ''))).toEqual(CONTRACT_BYTES);
  });

  it('REQ-CH-005 a missing bucket is CONFIG_INVALID', async () => {
    const adapter = createS3OutboundAdapter(adapterOptions);
    await expect(
      adapter.test(
        {
          bucket: `spur-missing-${randomUUID()}`,
          endpoint,
          region: 'us-east-1',
          keyPrefix: '',
          rename: true,
        },
        secrets,
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});

describe('s3 put under a stop signal (WP-411)', () => {
  it.each([true, false])(
    'REQ-ENG-006 AC1 an abort part way closes the connection and leaves no object (rename: %s)',
    async (rename) => {
      const bucket = await newBucket();
      const proxy = await startProxy();
      const clients = createAwsS3ClientFactory({ maxAttempts: 1 });
      const adapter = createS3OutboundAdapter({ ...adapterOptions, clientFactory: clients });
      const settings = {
        bucket,
        region: 'us-east-1',
        endpoint: proxy.endpoint,
        keyPrefix: 'out/',
        rename,
      };
      const half = Buffer.alloc(256 * 1024, 'x');
      const size = 2 * half.length;
      const fileOf = (open: () => Readable) => ({
        artifactId: randomUUID(),
        filename: 'INVOIC_1.edi',
        size,
        sha256: '0'.repeat(64),
        open: async () => open(),
      });
      const ctxOf = (signal: AbortSignal) => ({
        tenantId: TENANT,
        channel: {
          id: CHANNEL_ID,
          code: 'out',
          name: 'Out',
          direction: 'out' as const,
          type: 's3',
          settings: {},
          timezone: 'UTC',
          archive: false,
        },
        runId: '0190a8f0-0000-7000-8000-0000000000f4',
        clock: nearNow(),
        logger: { info() {}, warn() {}, error() {} },
        signal,
      });
      try {
        const controller = new AbortController();
        let sent = false;
        const stalled = new Readable({
          read() {
            if (!sent) this.push(half);
            sent = true;
          },
        });
        const send = adapter
          .send(
            ctxOf(controller.signal),
            fileOf(() => stalled),
            settings,
            secrets,
          )
          .catch((error: unknown) => error);
        const upload = await vi.waitFor(() => {
          const found = proxy.connections.find((c) => c.bytes > half.length);
          if (found === undefined) throw new Error('the upload has not started');
          return found;
        });
        const abortedAt = performance.now();
        controller.abort();
        expect(await send).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
        expect(performance.now() - abortedAt).toBeLessThan(1_000);
        await vi.waitFor(() => expect(upload.closed).toBe(true));
        // Time for the server to finish what it received.
        await sleep(300);
        expect(await names(bucket, 'out/')).toEqual([]);

        const whole = () => Readable.from([half, half]);
        await adapter.send(ctxOf(new AbortController().signal), fileOf(whole), settings, secrets);
        expect(await names(bucket, 'out/')).toEqual(['INVOIC_1.edi']);
      } finally {
        clients.destroy();
        await proxy.close();
      }
    },
  );
});
