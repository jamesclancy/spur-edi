import { type AddressInfo, createServer, type Server } from 'node:net';
import { createAdapters, MemorySecretStore } from '@spur/adapters-local';
import {
  checkAddress,
  DESTINATION_REFUSED_MESSAGE,
  type DestinationResolver,
  destinationPolicyFor,
  testChannel,
} from '@spur/channels';
import { isSpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as registryModule from '../src/channel-registry.ts';
import { parseApiEnv } from '../src/config.ts';
import { buildApi } from '../src/wiring.ts';
import { captureLogger, clock } from './fakes.ts';

// WP-531 deliverables 2 and 3: SPUR_CHANNEL_ALLOWED_NETWORKS and the policy buildApi passes.

vi.mock('../src/channel-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/channel-registry.ts')>();
  return { ...actual, apiChannelRegistry: vi.fn(actual.apiChannelRegistry) };
});

// Port 1 on loopback refuses connections; nothing here connects to the database.
const DB = 'postgres://spur_app:wiring-pw@127.0.0.1:1/spur';
const VALUE = '10.20.0.0/99';

function build(source: Record<string, string>) {
  return buildApi(
    // WP-535: under aws the OIDC issuer must be https; the default is the local http one.
    { SPUR_DATABASE_URL: DB, SPUR_OIDC_ISSUER: 'https://idp.example/pool', ...source },
    captureLogger(),
    createAdapters('memory', {}),
  );
}
const passed = () => vi.mocked(registryModule.apiChannelRegistry).mock.calls.at(-1)?.[0];

describe('WP-531 AC4 SPUR_CHANNEL_ALLOWED_NETWORKS', () => {
  it('CR-038 REQ-CON-003 parses a comma-separated list of IPv4 and IPv6 CIDRs, default empty', () => {
    expect(parseApiEnv({ SPUR_DATABASE_URL: DB }).SPUR_CHANNEL_ALLOWED_NETWORKS).toEqual([]);
    expect(
      parseApiEnv({
        SPUR_DATABASE_URL: DB,
        SPUR_CHANNEL_ALLOWED_NETWORKS: ' 10.20.0.0/16, fd00:1::/32 ,',
      }).SPUR_CHANNEL_ALLOWED_NETWORKS,
    ).toEqual(['10.20.0.0/16', 'fd00:1::/32']);
  });

  it.each([
    VALUE,
    '10.20.0.1/16',
    'partner.example/24',
    '10.20.0.0',
    // Non-standard IPv4 forms that URL host parsing would widen or reinterpret.
    '012.0.0.0/8',
    '0xa.0.0.0/8',
    '167772160/8',
    '10.20.0/16',
    '10.20.0.0/016',
  ])(
    'CR-038 AC4 a malformed entry (%s) stops the API at start with CONFIG_INVALID, without the value',
    (value) => {
      let caught: unknown;
      try {
        build({ SPUR_RUNTIME: 'aws', SPUR_CHANNEL_ALLOWED_NETWORKS: `192.0.2.0/24,${value}` });
      } catch (error) {
        caught = error;
      }
      expect(isSpurError(caught) && caught.code).toBe('CONFIG_INVALID');
      const text = JSON.stringify((caught as { toJSON(): unknown }).toJSON());
      expect(text).toContain('SPUR_CHANNEL_ALLOWED_NETWORKS');
      expect(text).not.toContain(value);
      expect((caught as Error).message).not.toContain(value);
    },
  );
});

describe('WP-531 deliverable 3 buildApi passes the policy of its runtime', () => {
  it.each([
    ['aws', true],
    ['memory', false],
  ] as const)(
    'CR-038 REQ-ARC-002 under %s the registry policy enforces: %s',
    async (runtime, on) => {
      const api = build({ SPUR_RUNTIME: runtime, SPUR_CHANNEL_ALLOWED_NETWORKS: '10.20.0.0/16' });
      try {
        expect(passed()?.destinations).toEqual({ enforce: on, allowedNetworks: ['10.20.0.0/16'] });
      } finally {
        await api.close();
      }
    },
  );
});

describe('WP-531 AC3 an operator allowed network gets past the policy', () => {
  let server: Server;
  let port: number;
  let connections = 0;
  beforeAll(async () => {
    server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  const policyOf = (networks: string) => {
    const env = parseApiEnv({
      SPUR_DATABASE_URL: DB,
      SPUR_RUNTIME: 'aws',
      SPUR_OIDC_ISSUER: 'https://idp.example/pool',
      SPUR_CHANNEL_ALLOWED_NETWORKS: networks,
    });
    return destinationPolicyFor(env.SPUR_RUNTIME, env.SPUR_CHANNEL_ALLOWED_NETWORKS);
  };

  it('CR-038 open point 2 AC3 addresses in SPUR_CHANNEL_ALLOWED_NETWORKS=10.20.0.0/16 pass, others do not', () => {
    const policy = policyOf('10.20.0.0/16');
    expect(checkAddress(policy, '10.20.3.4')).toEqual({ allowed: true });
    expect(checkAddress(policy, '::ffff:10.20.3.4')).toEqual({ allowed: true });
    expect(checkAddress(policy, '10.21.0.1').allowed).toBe(false);
  });

  // SPEC-Q-586: the policy checks the address the socket then connects to, so a 10.20.0.0/16
  // address cannot be redirected to a loopback listener. The partner's private link is stood in
  // for by a name that resolves to loopback, with loopback as the operator's allowed network.
  it('CR-038 open point 2 SPEC-Q-586 AC3 testChannel reaches a listener in an allowed network', async () => {
    const resolve: DestinationResolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const channel: CompiledChannel = {
      id: '0190a8f0-0000-7000-8000-000000000531',
      code: 'VPC-PARTNER',
      name: 'Partner on a private link',
      direction: 'out',
      type: 'http-out',
      settings: { url: `https://partner.vpc.test:${port}/in` } as CompiledChannel['settings'],
      timezone: 'UTC',
      archive: false,
      secretRef: 'channel/vpc',
    };
    const secrets = new MemorySecretStore();
    await secrets.put('channel/vpc', {});
    const runWith = (networks: string) =>
      testChannel(channel, {
        registry: registryModule.apiChannelRegistry({
          clock,
          localdir: false,
          destinations: policyOf(networks),
          resolve,
        }),
        secrets,
        clock,
      });
    const refused = await runWith('10.20.0.0/16');
    expect(refused).toMatchObject({ ok: false, message: DESTINATION_REFUSED_MESSAGE });
    expect(connections).toBe(0);
    const allowed = await runWith('10.20.0.0/16,127.0.0.0/8');
    expect(allowed.message).not.toBe(DESTINATION_REFUSED_MESSAGE);
    expect(connections).toBeGreaterThan(0);
  });
});
