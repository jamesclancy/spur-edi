import { MemorySecretStore } from '@spur/adapters-local';
import { type AnyOutboundAdapter, createChannelRegistry } from '@spur/channels';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { Clock, CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CHANNEL_TEST_EVENT,
  createChannelTestHandler,
  createLambdaChannelTester,
  type LambdaInvoke,
} from '../src/index.ts';

// Q-725: under `aws` the API runs `testChannel` by invoking the channel-subnet function. The
// invoker and the function's handler are tested together offline: the fake invoke passes the
// JSON payload to the real handler, as Lambda would.

const clock: Clock = { now: () => new Date('2026-12-25T10:00:00.000Z') };
const SECRET = { password: 'Channel-pa55word-725' };

const channel: CompiledChannel = {
  id: '0190a8f0-0000-7000-8000-000000000725',
  code: 'PARTNER-OUT',
  name: 'Partner',
  direction: 'out',
  type: 'probe',
  settings: { host: 'partner.example' } as unknown as CompiledChannel['settings'],
  timezone: 'UTC',
  archive: false,
  secretRef: 'channel/t1/c725',
};

/** An outbound type whose test records what it was given and answers `answer`. */
function probeRegistry(answer: () => Promise<{ ok: boolean }>) {
  const seen: { settings: unknown; secrets: unknown }[] = [];
  const adapter: AnyOutboundAdapter = {
    type: 'probe',
    settings: z.strictObject({ host: z.string() }),
    secretFields: [{ name: 'password', required: true }],
    supportsRename: false,
    send: async () => {
      throw new Error('not used');
    },
    test: async (settings, secrets) => {
      seen.push({ settings, secrets });
      const { ok } = await answer();
      return { ok, latencyMs: null, errorCode: ok ? null : 'CHANNEL_AUTH', message: null };
    },
  };
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registry.registerOutbound(adapter);
  return { registry, seen };
}

async function harness(answer = async () => ({ ok: true })) {
  const secrets = new MemorySecretStore();
  await secrets.put('channel/t1/c725', SECRET);
  const { registry, seen } = probeRegistry(answer);
  const handler = createChannelTestHandler({ registry, secrets, clock });
  const payloads: string[] = [];
  const invoke: LambdaInvoke = async ({ functionName, payload }) => {
    expect(functionName).toBe('spur-test-channel-test');
    payloads.push(payload);
    try {
      return { payload: JSON.stringify(await handler(JSON.parse(payload))) };
    } catch {
      return { payload: '{"errorType":"SpurError"}', functionError: 'Unhandled' };
    }
  };
  const tester = createLambdaChannelTester({ functionName: 'spur-test-channel-test', invoke });
  return { tester, handler, seen, payloads };
}

describe('Q-725 the aws connection test runs in the channel function', () => {
  it('REQ-CH-005 Q-725 the invoker sends the channel and returns the function result', async () => {
    const { tester, seen, payloads } = await harness();
    const result = await tester(channel);
    expect(result).toEqual({ ok: true, latencyMs: 0, errorCode: null, message: null });
    expect(JSON.parse(payloads[0] ?? '')).toEqual({ kind: CHANNEL_TEST_EVENT, channel });
    // The function reads the secret from its own store.
    expect(seen).toEqual([{ settings: { host: 'partner.example' }, secrets: SECRET }]);
  });

  it('REQ-SEC-003 Q-725 the request carries the secret ref, never a secret value', async () => {
    const { tester, payloads } = await harness();
    await tester(channel);
    expect(payloads.join('')).toContain('channel/t1/c725');
    expect(payloads.join('')).not.toContain(SECRET.password);
  });

  it('REQ-CH-005 Q-725 a failed test comes back as the function answered it', async () => {
    const { tester } = await harness(async () => ({ ok: false }));
    expect(await tester(channel)).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
  });

  it('REQ-CON-003 Q-725 the handler refuses an event that is not a channel test request', async () => {
    const { handler } = await harness();
    await expect(handler({ kind: 'every15m' })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(handler({ kind: CHANNEL_TEST_EVENT, channel: { id: 1 } })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('REQ-CON-004 Q-725 a function error or a malformed answer is a typed failure, never a throw', async () => {
    const failing = createLambdaChannelTester({
      functionName: 'f',
      invoke: async () => ({
        payload: `{"errorMessage":"${SECRET.password}"}`,
        functionError: 'Unhandled',
      }),
    });
    const malformed = createLambdaChannelTester({
      functionName: 'f',
      invoke: async () => ({ payload: '{"ok":"yes"}' }),
    });
    const rejected = createLambdaChannelTester({
      functionName: 'f',
      invoke: async () => {
        throw new Error(`network ${SECRET.password}`);
      },
    });
    for (const tester of [failing, malformed, rejected]) {
      const result = await tester(channel);
      expect(result).toEqual({
        ok: false,
        latencyMs: null,
        errorCode: 'INTERNAL',
        message: 'The connection test could not run',
      });
    }
  });
});
