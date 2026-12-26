import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { DESTINATION_REFUSED_MESSAGE } from '../src/destination/index.ts';
import { toChannelError } from '../src/errors.ts';
import { createChannelRegistry } from '../src/registry.ts';
import {
  createS3InboundAdapter,
  createS3OutboundAdapter,
  registerS3Channel,
  type S3AdapterOptions,
  type S3ClientFactory,
} from '../src/s3/index.ts';
import { testChannel } from '../src/test-connection.ts';
import type { ChannelCtx, OutgoingFile } from '../src/types.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { CHANNEL_ID, captureLogger, TENANT } from './helpers.ts';

// Q-704 (WP-604b deliverable 5): under `aws` an `s3` channel uses only its own credentials and
// never names one of the deployment's own buckets. Under `local` and `memory` nothing changes.

const KEYS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'channel-secret-key-704' };
const OWN = ['spur-test-payloads', 'spur-test-as2'];
const clock = new TestClock('2026-12-25T10:00:00.000Z');

/** A factory that records each client config and answers like an empty, reachable bucket. */
function recordingFactory() {
  const configs: Parameters<S3ClientFactory>[0][] = [];
  const factory: S3ClientFactory = (config) => {
    configs.push(config);
    return {
      list: async () => [],
      headBucket: async () => undefined,
      head: async () => null,
      put: async () => undefined,
      copy: async () => undefined,
      delete: async () => undefined,
      get: async () => Readable.from([]),
    } as unknown as ReturnType<S3ClientFactory>;
  };
  return { configs, factory };
}

const AWS = (factory: S3ClientFactory): S3AdapterOptions => ({
  clientFactory: factory,
  requireCredentials: true,
  deploymentBuckets: OWN,
});

function channelOf(direction: 'in' | 'out', bucket: string): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: 'drop',
    name: 'Partner drop',
    direction,
    type: 's3',
    settings: { bucket } as CompiledChannel['settings'],
    secretRef: 'channel/s3',
    timezone: 'UTC',
    archive: false,
  };
}

const file: OutgoingFile = {
  artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
  filename: 'order.edi',
  size: 1,
  sha256: createHash('sha256').update('x').digest('hex'),
  open: async () => Readable.from([Buffer.from('x')]),
};

const ctx = (channel: CompiledChannel): ChannelCtx => ({
  tenantId: TENANT,
  channel,
  runId: '0190a8f0-0000-7000-8000-0000000000f0',
  clock,
  logger: captureLogger(),
  signal: new AbortController().signal,
});

async function failure(run: () => Promise<unknown>) {
  return toChannelError(
    await run().then(
      () => new Error('no failure'),
      (e: unknown) => e,
    ),
  );
}

describe('Q-704 s3 channels under aws need their own credentials', () => {
  it('Q-704 REQ-SEC-001 AC6 testChannel without credentials is CHANNEL_AUTH and builds no client', async () => {
    const { configs, factory } = recordingFactory();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, AWS(factory));
    const secrets = createStaticSecretStore({ 'channel/s3': {} });
    for (const direction of ['in', 'out'] as const) {
      const result = await testChannel(channelOf(direction, 'partner-drop'), {
        registry,
        secrets,
        clock,
      });
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
      expect(result.message).toMatch(/needs credentials/);
    }
    expect(configs).toEqual([]);
  });

  it('Q-704 AC6 poll and send without credentials are CHANNEL_AUTH and never use the role', async () => {
    const { configs, factory } = recordingFactory();
    const inbound = createS3InboundAdapter(AWS(factory));
    const outbound = createS3OutboundAdapter(AWS(factory));
    const settingsIn = inbound.settings.parse({ bucket: 'partner-drop' });
    const settingsOut = outbound.settings.parse({ bucket: 'partner-drop' });
    const polled = await failure(async () => {
      for await (const _ of inbound.poll?.(ctx(channelOf('in', 'partner-drop')), settingsIn, {}) ??
        []) {
        // nothing is listed
      }
    });
    const sent = await failure(() =>
      outbound.send(ctx(channelOf('out', 'partner-drop')), file, settingsOut, {}),
    );
    for (const error of [polled, sent]) {
      expect(error.code).toBe('CHANNEL_AUTH');
      expect(error.message).toMatch(/needs credentials/);
    }
    expect(configs).toEqual([]);
  });

  it('Q-704 AC6 with credentials the client gets exactly the channel credentials', async () => {
    const { configs, factory } = recordingFactory();
    const outbound = createS3OutboundAdapter(AWS(factory));
    const result = await outbound.test(outbound.settings.parse({ bucket: 'partner-drop' }), KEYS);
    expect(result.ok).toBe(true);
    expect(configs).toEqual([{ region: 'us-east-1', forcePathStyle: false, credentials: KEYS }]);
  });
});

describe("Q-704 s3 channels under aws never name the deployment's own buckets", () => {
  it('Q-704 REQ-CH-013 AC6 saving a channel that names an own bucket is CONFIG_INVALID', () => {
    const { factory } = recordingFactory();
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerS3Channel(registry, AWS(factory));
    for (const direction of ['in', 'out'] as const) {
      expect(() => registry.parseSettings('s3', direction, { bucket: OWN[0] })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
      expect(registry.parseSettings('s3', direction, { bucket: 'partner-drop' })).toMatchObject({
        bucket: 'partner-drop',
      });
    }
  });

  it('Q-704 REQ-CH-013 AC6 connecting to an own bucket is CHANNEL_UNREACHABLE and builds no client', async () => {
    const { configs, factory } = recordingFactory();
    const inbound = createS3InboundAdapter(AWS(factory));
    const outbound = createS3OutboundAdapter(AWS(factory));
    // Stored before the rule, so its settings got past the save-time check.
    const stored = { bucket: 'spur-test-as2', region: 'us-east-1', prefix: '', keyPrefix: '' };
    const errors = [
      await failure(() => inbound.test(stored as never, KEYS)),
      await failure(() => outbound.test(stored as never, KEYS)),
      await failure(() =>
        outbound.send(ctx(channelOf('out', 'spur-test-as2')), file, stored as never, KEYS),
      ),
    ];
    for (const error of errors) {
      expect(error.code).toBe('CHANNEL_UNREACHABLE');
      expect(error.message).toBe(DESTINATION_REFUSED_MESSAGE);
    }
    expect(configs).toEqual([]);
  });

  it('Q-704 REQ-CH-013 AC10 under local and memory nothing changes', async () => {
    const { configs, factory } = recordingFactory();
    const outbound = createS3OutboundAdapter({ clientFactory: factory });
    const settings = outbound.settings.parse({ bucket: OWN[0] });
    expect((await outbound.test(settings, {})).ok).toBe(true);
    expect(configs).toEqual([{ region: 'us-east-1', forcePathStyle: false }]);
  });
});
