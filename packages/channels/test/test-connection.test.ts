import { describe, expect, it } from 'vitest';
import { testChannel, withTimeout } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { inboundChannel, outboundChannel, PASSWORD, setup } from './helpers.ts';

describe('testChannel', () => {
  it('REQ-CH-005 a healthy fake returns ok with latency measured by the test clock', async () => {
    const s = setup({ latencyMs: 42 });
    const result = await testChannel(inboundChannel(), {
      registry: s.registry,
      secrets: s.secrets,
      clock: s.clock,
      logger: s.logger,
    });
    expect(result).toEqual({ ok: true, latencyMs: 42, errorCode: null, message: null });
    const out = await testChannel(outboundChannel(), {
      registry: s.registry,
      secrets: s.secrets,
      clock: s.clock,
    });
    expect(out).toEqual({ ok: true, latencyMs: 42, errorCode: null, message: null });
  });

  it.each([
    ['auth', 'CHANNEL_AUTH'],
    ['unreachable', 'CHANNEL_UNREACHABLE'],
    ['timeout', 'CHANNEL_UNREACHABLE'],
  ] as const)(
    'REQ-CH-005 failure %s returns ok false with %s and a safe message',
    async (failure, code) => {
      const s = setup({ latencyMs: 5 });
      s.remote.failure = failure;
      const result = await testChannel(inboundChannel(), {
        registry: s.registry,
        secrets: s.secrets,
        clock: s.clock,
        logger: s.logger,
        timeoutMs: 20,
      });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe(code);
      expect(result.message).toBeTruthy();
      expect(result.message).not.toMatch(/fake\.invalid|password|ECONNREFUSED/);
      expect(result.message).not.toContain(PASSWORD);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    },
  );

  it('REQ-CH-005 configuration problems return ok false before connecting', async () => {
    const s = setup();
    const noSecret = await testChannel(inboundChannel(), {
      registry: s.registry,
      secrets: createStaticSecretStore(),
      clock: s.clock,
    });
    expect(noSecret).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID', latencyMs: null });
    const badSettings = await testChannel(inboundChannel({ folder: '' }), {
      registry: s.registry,
      secrets: s.secrets,
      clock: s.clock,
    });
    expect(badSettings).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    const unknownType = await testChannel(
      { ...inboundChannel(), type: 'sftp' },
      {
        registry: s.registry,
        secrets: s.secrets,
        clock: s.clock,
      },
    );
    expect(unknownType).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(s.remote.connections).toBe(0);
  });

  it('REQ-CH-005 withTimeout resolves when the promise settles first', async () => {
    await expect(withTimeout(Promise.resolve(3), 1000)).resolves.toBe(3);
  });
});
