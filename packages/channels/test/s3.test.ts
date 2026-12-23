import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { pollChannel } from '../src/poll.ts';
import { createChannelRegistry } from '../src/registry.ts';
import {
  createS3InboundAdapter,
  createS3OutboundAdapter,
  normalizePrefix,
  registerS3Channel,
  s3InboundSettingsSchema,
  s3OutboundSettingsSchema,
} from '../src/s3/index.ts';
import { createChannelStateStore } from '../src/state.ts';
import { testChannel } from '../src/test-connection.ts';
import type { ChannelCtx, OutgoingFile } from '../src/types.ts';
import {
  CONTRACT_BYTES,
  createReferenceSink,
  createStaticSecretStore,
  describeInboundChannel,
  describeOutboundChannel,
  MemoryS3Server,
  s3OperationsAsRenames,
} from '../testing/index.ts';
import { CHANNEL_ID, captureLogger, TENANT } from './helpers.ts';

const BUCKET = 'partner-drop';
const KEYS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'memory-secret-key' };
const WRONG = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wrong-secret-key' };
const LOCAL = { endpoint: 'http://s3.localhost:7070' };

function server() {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const s3 = new MemoryS3Server({ clock, ...KEYS });
  s3.createBucket(BUCKET);
  return { clock, s3 };
}

// WP-402 AC6 against the memory server here; adapters-aws runs the same suites against the
// local S3-compatible server (test:int).
describeInboundChannel('s3 (memory server)', async () => {
  const { clock, s3 } = server();
  return {
    adapter: createS3InboundAdapter({ clientFactory: s3.factory, allowEndpointOverride: true }),
    settings: { bucket: BUCKET, prefix: 'in', ...LOCAL },
    secrets: KEYS,
    wrongSecrets: WRONG,
    unreachableSettings: { bucket: BUCKET, endpoint: 'http://unreachable.localhost:1' },
    moveTo: 'in/done',
    remote: {
      put: async (name, bytes) => s3.putObject(BUCKET, `in/${name}`, bytes),
      append: async (name, bytes) => {
        const old = s3.readObject(BUCKET, `in/${name}`) ?? new Uint8Array();
        s3.putObject(BUCKET, `in/${name}`, Buffer.concat([old, bytes]));
      },
      names: async () =>
        s3
          .keys(BUCKET)
          .filter((k) => k.startsWith('in/') && !k.slice(3).includes('/'))
          .map((k) => k.slice(3)),
      movedNames: async () =>
        s3
          .keys(BUCKET)
          .filter((k) => k.startsWith('in/done/'))
          .map((k) => k.slice(8)),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});

describeOutboundChannel('s3 (memory server)', async () => {
  const { clock, s3 } = server();
  return {
    adapter: createS3OutboundAdapter({ clientFactory: s3.factory, allowEndpointOverride: true }),
    settings: { bucket: BUCKET, keyPrefix: 'out/', ...LOCAL },
    secrets: KEYS,
    wrongSecrets: WRONG,
    unreachableSettings: { bucket: BUCKET, endpoint: 'http://unreachable.localhost:1' },
    remote: {
      put: async (name, bytes) => s3.putObject(BUCKET, `out/${name}`, bytes),
      read: async (name) => s3.readObject(BUCKET, `out/${name}`),
      names: async () =>
        s3
          .keys(BUCKET)
          .filter((k) => k.startsWith('out/'))
          .map((k) => k.slice(4)),
      operations: async () => s3OperationsAsRenames(s3.log, 'out/'),
      connections: async () => s3.requests,
    },
    clock,
  };
});

function channelOf(direction: 'in' | 'out', settings: Record<string, unknown>): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: 'drop',
    name: 'Partner drop',
    direction,
    type: 's3',
    settings: settings as CompiledChannel['settings'],
    secretRef: 'channel/s3',
    timezone: 'UTC',
    archive: false,
  };
}

function outgoing(filename: string, bytes: Uint8Array): OutgoingFile {
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([Buffer.from(bytes)]),
  };
}

function ctxFor(clock: TestClock, channel: CompiledChannel): ChannelCtx {
  return {
    tenantId: TENANT,
    channel,
    runId: '0190a8f0-0000-7000-8000-0000000000f0',
    clock,
    logger: captureLogger(),
    signal: new AbortController().signal,
  };
}

describe('s3 inbound, poll path (WP-402 AC1)', () => {
  const setup = (postAction: 'delete' | 'move' | 'leave') => {
    const { clock, s3 } = server();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, { clientFactory: s3.factory, allowEndpointOverride: true });
    const tracking = createMemoryTrackingStore({ clock });
    const blobs = new MemoryBlobStore({ clock });
    const sink = createReferenceSink({ blobs, tracking, clock });
    const settings = {
      bucket: BUCKET,
      prefix: 'in/',
      minAgeSeconds: 0,
      postAction,
      ...(postAction === 'move' ? { moveTo: 'archive' } : {}),
      ...LOCAL,
    };
    const poll = () =>
      pollChannel(channelOf('in', settings), {
        tenantId: TENANT,
        registry,
        secrets: createStaticSecretStore({ 'channel/s3': KEYS }),
        state: createChannelStateStore(tracking, clock, TENANT),
        sink,
        clock,
        logger: captureLogger(),
        runId: '0190a8f0-0000-7000-8000-0000000000f1',
      });
    return { s3, sink, poll };
  };

  it('REQ-CH-002 poll path: the post-action runs only after the sink resolves', async () => {
    const { s3, sink, poll } = setup('delete');
    s3.putObject(BUCKET, 'in/order.edi', CONTRACT_BYTES);
    const receive = sink.receive.bind(sink);
    const seenDuringReceive: string[][] = [];
    sink.receive = async (...args) => {
      seenDuringReceive.push(s3.keys(BUCKET));
      const result = await receive(...args);
      seenDuringReceive.push(s3.keys(BUCKET));
      return result;
    };
    const result = await poll();
    expect(result).toMatchObject({ received: 1, failed: 0 });
    expect(seenDuringReceive).toEqual([['in/order.edi'], ['in/order.edi']]);
    expect(s3.keys(BUCKET)).toEqual([]);
  });

  it('REQ-CH-002 poll path: a failed receive leaves the object untouched', async () => {
    const { s3, sink, poll } = setup('delete');
    s3.putObject(BUCKET, 'in/order.edi', CONTRACT_BYTES);
    sink.failNext = new Error('store failed');
    const result = await poll();
    expect(result).toMatchObject({ received: 0, failed: 1 });
    expect(s3.keys(BUCKET)).toEqual(['in/order.edi']);
    expect(s3.log.filter((op) => op.op !== 'get')).toEqual([]);
  });

  it('REQ-CH-002 poll path: move copies under moveTo, then deletes; deeper keys and temp uploads are not listed', async () => {
    const { s3, sink, poll } = setup('move');
    s3.putObject(BUCKET, 'in/order.edi', CONTRACT_BYTES);
    s3.putObject(BUCKET, 'in/sub/deeper.edi', CONTRACT_BYTES);
    s3.putObject(BUCKET, 'in/.upload.edi.spur-tmp', CONTRACT_BYTES);
    const result = await poll();
    expect(result).toMatchObject({ received: 1 });
    expect(sink.received.map((r) => r.filename)).toEqual(['order.edi']);
    expect(s3.keys(BUCKET)).toEqual([
      'archive/order.edi',
      'in/.upload.edi.spur-tmp',
      'in/sub/deeper.edi',
    ]);
  });

  it('REQ-CH-002 poll path: leave keeps the object and runs no write', async () => {
    const { s3, poll } = setup('leave');
    s3.putObject(BUCKET, 'in/order.edi', CONTRACT_BYTES);
    expect(await poll()).toMatchObject({ received: 1 });
    expect(s3.keys(BUCKET)).toEqual(['in/order.edi']);
    expect(s3.log.filter((op) => op.op !== 'get')).toEqual([]);
  });
});

describe('s3 outbound (WP-402 AC3)', () => {
  const send = async (
    settings: Record<string, unknown>,
    file: OutgoingFile,
    s3: MemoryS3Server,
    clock: TestClock,
  ) => {
    const adapter = createS3OutboundAdapter({ clientFactory: s3.factory });
    const channel = channelOf('out', settings);
    return adapter.send(
      ctxFor(clock, channel),
      file,
      s3OutboundSettingsSchema.parse(settings),
      KEYS,
    );
  };

  it('REQ-CH-001 writes the exact bytes under the final key through a temporary key', async () => {
    const { clock, s3 } = server();
    const receipt = await send(
      { bucket: BUCKET, keyPrefix: 'to/acme' },
      outgoing('INVOIC_1.edi', CONTRACT_BYTES),
      s3,
      clock,
    );
    expect(receipt).toMatchObject({
      remoteName: 'INVOIC_1.edi',
      remoteId: 'to/acme/INVOIC_1.edi',
      bytes: CONTRACT_BYTES.length,
    });
    expect(s3.readObject(BUCKET, 'to/acme/INVOIC_1.edi')).toEqual(CONTRACT_BYTES);
    expect(s3.log).toEqual([
      { op: 'put', key: 'to/acme/.INVOIC_1.edi.spur-tmp' },
      { op: 'copy', from: 'to/acme/.INVOIC_1.edi.spur-tmp', to: 'to/acme/INVOIC_1.edi' },
      { op: 'delete', key: 'to/acme/.INVOIC_1.edi.spur-tmp' },
    ]);
  });

  it('REQ-ENG-006 a second send where the final key exists with the same size is skipped', async () => {
    const { clock, s3 } = server();
    const settings = { bucket: BUCKET, keyPrefix: 'to/acme/' };
    await send(settings, outgoing('INVOIC_1.edi', CONTRACT_BYTES), s3, clock);
    const before = s3.log.length;
    const repeat = { ...outgoing('INVOIC_1.edi', CONTRACT_BYTES), mayHaveSent: true };
    const again = await send(settings, repeat, s3, clock);
    expect(again).toMatchObject({ alreadyPresent: true, bytes: 0 });
    expect(s3.log.length).toBe(before);
  });

  it('REQ-ENG-006 a final key of another size is overwritten', async () => {
    const { clock, s3 } = server();
    s3.putObject(BUCKET, 'INVOIC_1.edi', CONTRACT_BYTES.subarray(0, 10));
    const receipt = await send(
      { bucket: BUCKET },
      outgoing('INVOIC_1.edi', CONTRACT_BYTES),
      s3,
      clock,
    );
    expect(receipt.alreadyPresent).toBeUndefined();
    expect(s3.readObject(BUCKET, 'INVOIC_1.edi')).toEqual(CONTRACT_BYTES);
  });

  it('REQ-CH-001 rename: false writes with a single put', async () => {
    const { clock, s3 } = server();
    await send(
      { bucket: BUCKET, rename: false },
      outgoing('INVOIC_1.edi', CONTRACT_BYTES),
      s3,
      clock,
    );
    expect(s3.log).toEqual([{ op: 'put', key: 'INVOIC_1.edi' }]);
  });

  it('REQ-CH-001 a filename with a key separator is CONFIG_INVALID', async () => {
    const { clock, s3 } = server();
    await expect(
      send({ bucket: BUCKET }, outgoing('a/b.edi', CONTRACT_BYTES), s3, clock),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});

describe('s3 connection settings (WP-402)', () => {
  it('REQ-CH-005 the endpoint override is refused unless the runner allows it', async () => {
    const { clock, s3 } = server();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, { clientFactory: s3.factory });
    const result = await testChannel(channelOf('out', { bucket: BUCKET, ...LOCAL }), {
      registry,
      secrets: createStaticSecretStore({ 'channel/s3': KEYS }),
      clock,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    expect(s3.configs).toEqual([]);
  });

  it('REQ-CH-005 builds the client config from settings and secrets', async () => {
    const { clock, s3 } = server();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, { clientFactory: s3.factory, allowEndpointOverride: true });
    const secrets = createStaticSecretStore({ 'channel/s3': KEYS });
    await testChannel(channelOf('in', { bucket: BUCKET, region: 'eu-west-1', ...LOCAL }), {
      registry,
      secrets,
      clock,
    });
    await testChannel(channelOf('out', { bucket: BUCKET, forcePathStyle: true }), {
      registry,
      secrets,
      clock,
    });
    expect(s3.configs).toEqual([
      {
        region: 'eu-west-1',
        endpoint: 'http://s3.localhost:7070',
        forcePathStyle: true,
        credentials: KEYS,
      },
      { region: 'us-east-1', forcePathStyle: true, credentials: KEYS },
    ]);
  });

  it('REQ-CH-004 without credentials the runtime role is used; one credential alone is CONFIG_INVALID', async () => {
    const clock = new TestClock('2026-06-01T10:00:00.000Z');
    const s3 = new MemoryS3Server({ clock });
    s3.createBucket(BUCKET);
    const adapter = createS3OutboundAdapter({ clientFactory: s3.factory });
    const settings = s3OutboundSettingsSchema.parse({ bucket: BUCKET });
    expect(await adapter.test(settings, {})).toMatchObject({ ok: true });
    expect(s3.configs[0]).toEqual({ region: 'us-east-1', forcePathStyle: false });
    await expect(adapter.test(settings, { accessKeyId: 'AKIDEXAMPLE' })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('REQ-CH-005 a missing bucket fails the test with CONFIG_INVALID', async () => {
    const { s3 } = server();
    const adapter = createS3InboundAdapter({ clientFactory: s3.factory });
    const settings = s3InboundSettingsSchema.parse({ bucket: 'no-such-bucket' });
    await expect(adapter.test(settings, KEYS)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it.each([
    [{ bucket: 'Bad_Bucket' }],
    [{ bucket: BUCKET, prefix: '/in' }],
    [{ bucket: BUCKET, prefix: 'in/../x' }],
    [{ bucket: BUCKET, region: 'nowhere' }],
    [{ bucket: BUCKET, endpoint: 'ftp://s3.localhost' }],
    [{ bucket: BUCKET, extra: true }],
  ])('REQ-CH-005 invalid settings %j are rejected', (settings) => {
    expect(s3InboundSettingsSchema.safeParse(settings).success).toBe(false);
  });

  it('REQ-CH-005 settings defaults and prefix normalisation', () => {
    expect(s3InboundSettingsSchema.parse({ bucket: BUCKET })).toMatchObject({
      region: 'us-east-1',
      prefix: '',
      postAction: 'leave',
    });
    expect(s3OutboundSettingsSchema.parse({ bucket: BUCKET })).toMatchObject({
      keyPrefix: '',
      rename: true,
    });
    expect(normalizePrefix('')).toBe('');
    expect(normalizePrefix('in')).toBe('in/');
    expect(normalizePrefix('in/')).toBe('in/');
  });

  it('REQ-CH-004 the registry lists the optional credential fields for s3', () => {
    const { s3 } = server();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, { clientFactory: s3.factory });
    expect(registry.types()).toEqual([{ type: 's3', directions: ['in', 'out'] }]);
    expect(registry.secretFields('s3').map((f) => [f.name, f.required])).toEqual([
      ['accessKeyId', false],
      ['secretAccessKey', false],
    ]);
  });
});

describe('s3 moveTo validation (WP-402 review)', () => {
  const move = (prefix: string, moveTo: string) =>
    s3InboundSettingsSchema.safeParse({ bucket: BUCKET, prefix, postAction: 'move', moveTo });

  it.each([
    ['in', 'in'],
    ['in', 'in/'],
    ['in/', 'in'],
    ['in/', 'in/'],
    ['a/b', 'a/b/'],
  ])(
    'REQ-CH-002 moveTo that normalises to the inbound prefix is refused (prefix %s, moveTo %s)',
    (prefix, moveTo) => {
      const result = move(prefix, moveTo);
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((i) => i.path.join('.'))).toContain('moveTo');
    },
  );

  it.each(['/archive', 'in/../archive', '..', 'archive/..'])(
    'REQ-CH-002 moveTo follows the key prefix rules: %s is refused',
    (moveTo) => {
      expect(move('in', moveTo).success).toBe(false);
    },
  );

  it.each([
    ['in', 'in/done'],
    ['in', 'archive'],
    ['', 'done'],
    ['in/done', 'in'],
  ])(
    'REQ-CH-002 moveTo outside the listed prefix is accepted (prefix %s, moveTo %s)',
    (prefix, moveTo) => {
      expect(move(prefix, moveTo).success).toBe(true);
    },
  );

  it('REQ-CH-002 a test with moveTo equal to the prefix is CONFIG_INVALID and leaves the object', async () => {
    const { clock, s3 } = server();
    s3.putObject(BUCKET, 'in/a.edi', CONTRACT_BYTES);
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, { clientFactory: s3.factory, allowEndpointOverride: true });
    const result = await testChannel(
      channelOf('in', {
        bucket: BUCKET,
        prefix: 'in',
        postAction: 'move',
        moveTo: 'in/',
        ...LOCAL,
      }),
      { registry, secrets: createStaticSecretStore({ 'channel/s3': KEYS }), clock },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    expect(s3.keys(BUCKET)).toEqual(['in/a.edi']);
  });
});
