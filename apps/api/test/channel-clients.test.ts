import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdapters, MemorySecretStore } from '@spur/adapters-local';
import {
  DESTINATION_REFUSED_MESSAGE,
  type DestinationResolver,
  destinationPolicyFor,
  type S3ClientFactory,
  testChannel,
} from '@spur/channels';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  type ApiChannelClients,
  apiChannelClients,
  apiChannelRegistry,
} from '../src/channel-registry.ts';
import { parseApiEnv } from '../src/config.ts';
import { captureLogger, clock } from './fakes.ts';

// WP-539 (Q-666): the API's registry gets the `s3` and `as2` clients of its runtime's worker.

const PROFILES = {
  localProfileId: 'p-0123456789abcdef0',
  partnerProfileId: 'p-0123456789abcdef1',
};
const AS2_IN = { agreementId: 'a-0123456789abcdef0', serverId: 's-0123456789abcdef0', ...PROFILES };
const AS2_OUT = { connectorId: 'c-0123456789abcdef0', ...PROFILES };
const S3 = { bucket: 'partner-drop', endpoint: 'http://127.0.0.1:7070' };

function channel(type: string, direction: 'in' | 'out', settings: object): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-000000000539',
    code: `${type}-${direction}`.toUpperCase(),
    name: 'Channel',
    direction,
    type,
    settings: settings as CompiledChannel['settings'],
    timezone: 'UTC',
    archive: false,
    secretRef: 'channel/wp539',
  };
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A client factory that records the calls and answers like an empty, reachable bucket. */
function fakeS3() {
  const calls: string[] = [];
  const factory: S3ClientFactory = () =>
    ({
      list: async (bucket: string) => {
        calls.push(`list:${bucket}`);
        return [];
      },
      headBucket: async (bucket: string) => {
        calls.push(`headBucket:${bucket}`);
      },
    }) as unknown as ReturnType<S3ClientFactory>;
  return { calls, factory };
}

function clientsFor(
  runtime: 'aws' | 'local' | 'memory',
  as2StubRoot: string,
  s3ClientFactory?: S3ClientFactory,
): ApiChannelClients {
  return apiChannelClients(runtime, {
    as2StubRoot,
    adapters: createAdapters('memory', {}),
    logger: captureLogger(),
    ...(s3ClientFactory === undefined ? {} : { s3ClientFactory }),
    // WP-604b: the aws clients name the region and the payload bucket.
    aws: {
      region: 'eu-west-1',
      payloadBucket: 'spur-test-payloads',
      deploymentBuckets: [],
      transferEnabled: true,
    },
  });
}

function registryFor(
  runtime: 'aws' | 'local' | 'memory',
  as2StubRoot: string,
  s3ClientFactory?: S3ClientFactory,
  resolve?: DestinationResolver,
) {
  return apiChannelRegistry({
    clock,
    localdir: false,
    destinations: destinationPolicyFor(runtime, []),
    ...(resolve === undefined ? {} : { resolve }),
    ...clientsFor(runtime, as2StubRoot, s3ClientFactory),
  });
}

async function run(registry: ReturnType<typeof registryFor>, c: CompiledChannel) {
  const secrets = new MemorySecretStore();
  await secrets.put('channel/wp539', {});
  return testChannel(c, { registry, secrets, clock });
}

/** A path that cannot be a folder: under a regular file. */
async function unusableRoot(): Promise<string> {
  const dir = await tempDir('b539-api-');
  const file = join(dir, 'not-a-folder');
  await writeFile(file, 'x');
  return join(file, 'stub');
}

describe('WP-539 AC3 as2 testChannel on the folder stub', () => {
  it.each(['local', 'memory'] as const)(
    'REQ-CH-005 Q-666 AC3 under %s an outbound and an inbound as2 channel answer ok with a usable stub',
    async (runtime) => {
      const registry = registryFor(runtime, await tempDir('b539-api-'));
      for (const c of [channel('as2', 'out', AS2_OUT), channel('as2', 'in', AS2_IN)]) {
        const result = await run(registry, c);
        expect(result).toMatchObject({ ok: true, errorCode: null, message: null });
        expect(typeof result.latencyMs).toBe('number');
      }
    },
  );

  it.each(['local', 'memory'] as const)(
    'REQ-CH-005 REQ-CON-008 AC3 under %s an unusable stub folder answers a typed error that names no path',
    async (runtime) => {
      const root = await unusableRoot();
      const registry = registryFor(runtime, root);
      for (const c of [channel('as2', 'out', AS2_OUT), channel('as2', 'in', AS2_IN)]) {
        const result = await run(registry, c);
        expect(result.ok).toBe(false);
        expect(result.errorCode).toMatch(/^CHANNEL_/);
        expect(result.message).not.toContain(root);
        expect(result.message).not.toContain('not-a-folder');
        expect(result.message).not.toContain('/');
      }
    },
  );
});

describe('WP-539 AC4 s3 under memory', () => {
  it('REQ-CH-005 Q-666 AC4 testChannel on an s3 channel answers CONFIG_INVALID naming the runtime', async () => {
    const registry = registryFor('memory', await tempDir('b539-api-'));
    const settings = { bucket: S3.bucket };
    for (const c of [channel('s3', 'in', settings), channel('s3', 'out', settings)]) {
      const result = await run(registry, c);
      expect(result).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
      expect(result.message).toContain('SPUR_RUNTIME=local');
    }
  });

  it('REQ-CH-005 Q-302 point 1 AC4 an s3 channel still saves under memory: its settings check passes', async () => {
    const registry = registryFor('memory', await tempDir('b539-api-'));
    expect(registry.parseSettings('s3', 'in', { bucket: 'partner-drop' })).toMatchObject({
      bucket: 'partner-drop',
    });
    expect(registry.parseSettings('s3', 'out', { bucket: 'partner-drop' })).toMatchObject({
      bucket: 'partner-drop',
    });
  });
});

describe('WP-539 AC1 s3 under local', () => {
  it('REQ-CH-005 Q-666 AC1 testChannel on s3 calls the client with the endpoint override allowed', async () => {
    const s3 = fakeS3();
    const registry = registryFor('local', await tempDir('b539-api-'), s3.factory);
    for (const c of [channel('s3', 'in', S3), channel('s3', 'out', S3)]) {
      const result = await run(registry, c);
      expect(result).toMatchObject({ ok: true, errorCode: null });
      expect(typeof result.latencyMs).toBe('number');
    }
    expect(s3.calls).toEqual(['list:partner-drop', 'headBucket:partner-drop']);
  });
});

describe('WP-539 AC5 aws', () => {
  it('REQ-SEC-012 AC5 s3 refuses the endpoint setting outside local', async () => {
    for (const runtime of ['aws', 'memory'] as const) {
      const s3 = fakeS3();
      const registry = registryFor(runtime, await tempDir('b539-api-'), s3.factory);
      const result = await run(registry, channel('s3', 'out', S3));
      expect(result).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
      expect(s3.calls).toEqual([]);
    }
    const s3 = fakeS3();
    const registry = registryFor('aws', await tempDir('b539-api-'), s3.factory);
    const result = await run(registry, channel('s3', 'out', S3));
    expect(result.message).toContain('endpoint');
  });

  it('REQ-SEC-012 CR-038 AC5 the destination policy still applies to host-based types under aws', async () => {
    const resolve: DestinationResolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const registry = registryFor('aws', await tempDir('b539-api-'), undefined, resolve);
    const result = await run(
      registry,
      channel('http-out', 'out', { url: 'https://partner.example.test/in' }),
    );
    expect(result).toMatchObject({ ok: false, message: DESTINATION_REFUSED_MESSAGE });
  });
});

describe('WP-539 deliverable 2 SPUR_AS2_STUB_DIR', () => {
  const DB = 'postgres://spur_app:pw@127.0.0.1:1/spur';
  it('REQ-CON-003 Q-666 defaults to docker/as2-stub and is resolved like the worker', () => {
    expect(parseApiEnv({ SPUR_DATABASE_URL: DB }).SPUR_AS2_STUB_DIR).toBe(
      join(process.cwd(), 'docker/as2-stub'),
    );
    expect(
      parseApiEnv({ SPUR_DATABASE_URL: DB, SPUR_AS2_STUB_DIR: '/srv/as2' }).SPUR_AS2_STUB_DIR,
    ).toBe('/srv/as2');
  });
});
