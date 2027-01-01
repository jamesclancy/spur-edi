import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { AS2_WITHOUT_TRANSFER_MESSAGE, registerAs2Channel } from '../src/as2/index.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { CHANNEL_ID, captureLogger, TENANT } from './helpers.ts';

// WP-844: a deployment without a Transfer Family server registers `as2` as unavailable. Settings
// still parse, so stored channels load, but the adapters refuse every test and send with
// CONFIG_INVALID and the reason, and there is no transport to call.

const OUT = {
  connectorId: 'c-0123456789abcdef0',
  localProfileId: 'p-0123456789abcdef3',
  partnerProfileId: 'p-0123456789abcdef4',
};
const IN = {
  agreementId: 'a-0123456789abcdef1',
  serverId: 's-0123456789abcdef2',
  localProfileId: 'p-0123456789abcdef3',
  partnerProfileId: 'p-0123456789abcdef4',
};

const channel = (direction: 'in' | 'out'): CompiledChannel => ({
  id: CHANNEL_ID,
  code: `as2-${direction}`,
  name: 'AS2',
  direction,
  type: 'as2',
  settings: (direction === 'in' ? IN : OUT) as CompiledChannel['settings'],
  timezone: 'UTC',
  archive: false,
});

function unavailableRegistry() {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerAs2Channel(registry, { unavailable: AS2_WITHOUT_TRANSFER_MESSAGE });
  return registry;
}

describe('as2 without Transfer Family (WP-844)', () => {
  it('WP-844 AC7 both directions are registered with the reason, and stored settings still parse', () => {
    const registry = unavailableRegistry();
    expect(registry.types()).toEqual([{ type: 'as2', directions: ['in', 'out'] }]);
    expect(registry.get('as2', 'in').unavailable).toBe(AS2_WITHOUT_TRANSFER_MESSAGE);
    expect(registry.get('as2', 'out').unavailable).toBe(AS2_WITHOUT_TRANSFER_MESSAGE);
    expect(registry.parseSettings('as2', 'out', OUT)).toMatchObject(OUT);
    expect(registry.parseSettings('as2', 'in', IN)).toMatchObject(IN);
    expect(AS2_WITHOUT_TRANSFER_MESSAGE).toMatch(/Transfer Family/);
  });

  it('WP-844 AC7 AC8 testChannel answers CONFIG_INVALID with the reason in both directions', async () => {
    const deps = {
      registry: unavailableRegistry(),
      secrets: createStaticSecretStore({}),
      clock: new TestClock('2027-01-01T00:00:00.000Z'),
    };
    for (const direction of ['in', 'out'] as const) {
      expect(await testChannel(channel(direction), deps)).toMatchObject({
        ok: false,
        errorCode: 'CONFIG_INVALID',
        message: AS2_WITHOUT_TRANSFER_MESSAGE,
      });
    }
  });

  it('WP-844 AC8 an outbound send is refused with CONFIG_INVALID and the reason', async () => {
    const adapter = unavailableRegistry().get('as2', 'out');
    const clock = new TestClock('2027-01-01T00:00:00.000Z');
    const send = adapter.send(
      {
        tenantId: TENANT,
        channel: channel('out'),
        runId: '0190a8f0-0000-7000-8000-0000000000f0',
        clock,
        logger: captureLogger(),
        signal: new AbortController().signal,
      },
      {
        artifactId: '0190a8f0-0000-7000-8000-0000000000a7',
        filename: 'ORDERS.edi',
        size: 3,
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        open: async () => Readable.from([Buffer.from('abc')]),
      },
      OUT,
      {},
    );
    await expect(send).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: AS2_WITHOUT_TRANSFER_MESSAGE,
    });
  });
});
