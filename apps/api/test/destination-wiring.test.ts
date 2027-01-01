import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { captureLogger, clock, offlineChannelClients } from './fakes.ts';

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
    {
      SPUR_DATABASE_URL: DB,
      SPUR_OIDC_ISSUER: 'https://idp.example/pool',
      // WP-604b: the aws channel clients name the region and the payload bucket.
      SPUR_AWS_REGION: 'eu-west-1',
      SPUR_S3_BUCKET: 'spur-test-payloads',
      ...source,
    },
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
          ...offlineChannelClients,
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

describe('WP-539 buildApi passes the s3 and as2 clients of its runtime (Q-666)', () => {
  const builtRegistry = () => vi.mocked(registryModule.apiChannelRegistry).mock.results.at(-1);
  const as2Out: CompiledChannel = {
    id: '0190a8f0-0000-7000-8000-000000000539',
    code: 'AS2-OUT',
    name: 'AS2',
    direction: 'out',
    type: 'as2',
    settings: {
      connectorId: 'c-0123456789abcdef0',
      localProfileId: 'p-0123456789abcdef0',
      partnerProfileId: 'p-0123456789abcdef1',
    } as CompiledChannel['settings'],
    timezone: 'UTC',
    archive: false,
    secretRef: 'channel/as2',
  };
  const testAs2 = async () => {
    const secrets = new MemorySecretStore();
    await secrets.put('channel/as2', {});
    const registry = builtRegistry()?.value as Parameters<typeof testChannel>[1]['registry'];
    return testChannel(as2Out, { registry, secrets, clock });
  };
  const s3Refusal = (factory: unknown) => {
    try {
      (factory as () => unknown)();
    } catch (error) {
      return isSpurError(error) ? `${error.code}: ${error.message}` : 'other';
    }
    return 'none';
  };

  it.each(['local', 'memory'] as const)(
    'REQ-CH-005 Q-666 under %s the as2 stub of SPUR_AS2_STUB_DIR answers the connection test',
    async (runtime) => {
      const stub = await mkdtemp(join(tmpdir(), 'b539-wiring-'));
      const api = build({ SPUR_RUNTIME: runtime, SPUR_AS2_STUB_DIR: stub });
      try {
        expect(passed()?.as2).toHaveProperty('inbox', expect.anything());
        expect(await testAs2()).toMatchObject({ ok: true, errorCode: null });
      } finally {
        await api.close();
        await rm(stub, { recursive: true, force: true });
      }
    },
  );

  it('REQ-CON-008 Q-666 an unusable SPUR_AS2_STUB_DIR does not stop the API; the as2 test fails typed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'b539-wiring-'));
    await writeFile(join(dir, 'file'), 'x');
    const api = build({ SPUR_RUNTIME: 'memory', SPUR_AS2_STUB_DIR: join(dir, 'file', 'stub') });
    try {
      const result = await testAs2();
      expect(result.ok).toBe(false);
      expect(result.errorCode).toMatch(/^CHANNEL_/);
      expect(result.message).not.toContain(dir);
    } finally {
      await api.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('REQ-CH-005 REQ-SEC-012 Q-666 Q-704 s3 has the endpoint override under local only, and no client under memory', async () => {
    const local = build({ SPUR_RUNTIME: 'local' });
    expect(passed()?.s3.allowEndpointOverride).toBe(true);
    await local.close();
    const memory = build({ SPUR_RUNTIME: 'memory' });
    expect(passed()?.s3.allowEndpointOverride).toBeUndefined();
    expect(s3Refusal(passed()?.s3.clientFactory)).toBe(
      'CONFIG_INVALID: s3 channels need SPUR_RUNTIME=local',
    );
    await memory.close();
    const aws = build({ SPUR_RUNTIME: 'aws' });
    expect(passed()?.s3.allowEndpointOverride).toBeUndefined();
    // WP-604b: the AWS SDK factory, with the channel's own credentials required (Q-704).
    expect(passed()?.s3.requireCredentials).toBe(true);
    expect(passed()?.as2).not.toHaveProperty('inbox');
    await aws.close();
  });
});
