import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  bootstrapBucket,
  createAwsS3ClientFactory,
  createLocalS3Client,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import { createAdapters, MemorySecretStore } from '@spur/adapters-local';
import { destinationPolicyFor, type S3ClientFactory, testChannel } from '@spur/channels';
import type { CompiledChannel } from '@spur/ports';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { apiChannelClients, apiChannelRegistry } from '../src/channel-registry.ts';
import { captureLogger, clock } from './fakes.ts';

// WP-539 AC1 and AC2 (Q-666): under SPUR_RUNTIME=local, `testChannel` on `s3` channels reaches the
// local S3 server of docker/compose.yaml (pinned image, random host port) through the clients the
// API now gets, the worker's.

// Placeholders for a throwaway container, not secrets.
const ROOT = { accessKeyId: 'b539accesskey', secretAccessKey: 'b539-secret-key-1234' };
const WRONG_SECRET = 'b539-wrong-secret-5678';

let server: StartedTestContainer;
let endpoint: string;
let bucket: string;
const factory = createAwsS3ClientFactory();
/** Every bucket operation the channel clients made, by name. */
const calls: string[] = [];

beforeAll(async () => {
  const compose = parse(
    readFileSync(fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url)), 'utf8'),
  ) as { services: { s3: { image: string; command: string[] } } };
  server = await new GenericContainer(compose.services.s3.image)
    .withEnvironment({
      ROOT_ACCESS_KEY_ID: ROOT.accessKeyId,
      ROOT_SECRET_ACCESS_KEY: ROOT.secretAccessKey,
      VGW_REGION: 'us-east-1',
      VGW_PORT: ':7070',
      VGW_HEALTH: '/health',
      VGW_QUIET: 'true',
    })
    .withCommand(compose.services.s3.command)
    .withTmpFs({ '/data': 'rw' })
    .withExposedPorts(7070)
    .withWaitStrategy(Wait.forHttp('/health', 7070).forStatusCode(200))
    .start();
  endpoint = `http://${server.getHost()}:${server.getMappedPort(7070)}`;
  bucket = `b539-${randomUUID()}`;
  const admin = createLocalS3Client(
    parseLocalStackEnv({
      SPUR_S3_ENDPOINT: endpoint,
      SPUR_AWS_ACCESS_KEY_ID: ROOT.accessKeyId,
      SPUR_AWS_SECRET_ACCESS_KEY: ROOT.secretAccessKey,
    }),
  );
  try {
    await bootstrapBucket(admin, bucket);
  } finally {
    admin.destroy();
  }
});
afterAll(async () => {
  factory.destroy();
  await server?.stop();
});

/** The real factory, with each call it hands to the server recorded. */
const recording: S3ClientFactory = (config) => {
  const client = factory(config);
  return new Proxy(client, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        calls.push(String(name));
        return member.apply(target, args);
      };
    },
  });
};

const registry = () =>
  apiChannelRegistry({
    clock,
    localdir: false,
    destinations: destinationPolicyFor('local', []),
    ...apiChannelClients('local', {
      as2StubRoot: tmpdir(),
      adapters: createAdapters('memory', {}),
      logger: captureLogger(),
      s3ClientFactory: recording,
    }),
  });

function channel(direction: 'in' | 'out', target: string): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-000000000539',
    code: `S3-${direction}`.toUpperCase(),
    name: 'Local S3',
    direction,
    type: 's3',
    settings: { bucket: target, endpoint } as CompiledChannel['settings'],
    timezone: 'UTC',
    archive: false,
    secretRef: 'channel/s3',
  };
}

async function run(direction: 'in' | 'out', secretAccessKey: string, target = bucket) {
  const secrets = new MemorySecretStore();
  await secrets.put('channel/s3', { accessKeyId: ROOT.accessKeyId, secretAccessKey });
  calls.length = 0;
  return testChannel(channel(direction, target), { registry: registry(), secrets, clock });
}

describe('WP-539 testChannel on s3 against the local S3 server', () => {
  it.each(['in', 'out'] as const)(
    'REQ-CH-005 Q-666 AC1 an %s s3 channel with good credentials answers ok with a latency',
    async (direction) => {
      const result = await run(direction, ROOT.secretAccessKey);
      expect(result).toEqual({
        ok: true,
        errorCode: null,
        message: null,
        latencyMs: expect.any(Number),
      });
      expect(calls).toEqual([direction === 'in' ? 'list' : 'headBucket']);
    },
  );

  it.each(['in', 'out'] as const)(
    'REQ-CH-005 REQ-CH-004 AC2 an %s s3 channel with refused credentials answers CHANNEL_AUTH without the secret',
    async (direction) => {
      const result = await run(direction, WRONG_SECRET);
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
      expect(calls.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(WRONG_SECRET);
      expect(JSON.stringify(result)).not.toContain(ROOT.secretAccessKey);
    },
  );

  it.each(['in', 'out'] as const)(
    'REQ-CH-005 AC2 an %s s3 channel on a bucket that does not exist answers a typed error from the server',
    async (direction) => {
      const result = await run(direction, ROOT.secretAccessKey, `b539-missing-${randomUUID()}`);
      expect(result.ok).toBe(false);
      expect(result.errorCode).not.toBeNull();
      expect(result.message).not.toMatch(/client configured|not configured/);
      expect(calls.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(ROOT.secretAccessKey);
    },
  );
});
