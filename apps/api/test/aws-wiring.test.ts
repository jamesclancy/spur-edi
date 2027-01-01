import { AwsS3ChannelClient } from '@spur/adapters-aws';
import { createAdapters, MemorySecretStore } from '@spur/adapters-local';
import {
  AS2_WITHOUT_TRANSFER_MESSAGE,
  type ChannelTestResult,
  DESTINATION_REFUSED_MESSAGE,
  testChannel,
} from '@spur/channels';
import type { ChannelRow, ChannelsRepository, Database } from '@spur/db';
import { createStagedUpload } from '@spur/graphql';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registryModule from '../src/channel-registry.ts';
import * as serverModule from '../src/server.ts';
import { channelInputErrors, databaseChannelsSource } from '../src/sources/channels.ts';
import { channelDestinationIssues } from '../src/sources/destinations.ts';
import * as sourcesModule from '../src/sources/index.ts';
import { buildApi } from '../src/wiring.ts';
import { captureLogger, clock, T } from './fakes.ts';

// WP-604b: the API under `aws` (AC5, AC6, AC8), the connection test through the channel function
// (Q-725) and the staging tag header of presigned uploads (Q-716). Memory adapters stand in for
// the AWS set, so nothing reaches AWS or the database.

vi.mock('../src/channel-registry.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/channel-registry.ts')>();
  return { ...actual, apiChannelRegistry: vi.fn(actual.apiChannelRegistry) };
});
vi.mock('../src/sources/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sources/index.ts')>();
  return { ...actual, realSources: vi.fn(actual.realSources) };
});
// Q-726: the Lambda invoke is replaced by a recorder, so no test can reach AWS.
const invoked = vi.hoisted(() => [] as { region: string; functionName: string; payload: string }[]);
vi.mock('@spur/adapters-aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spur/adapters-aws')>();
  return {
    ...actual,
    createAwsLambdaInvoke:
      ({ region }: { region: string }) =>
      async ({ functionName, payload }: { functionName: string; payload: string }) => {
        invoked.push({ region, functionName, payload });
        return { payload: '{"ok":true,"latencyMs":7,"errorCode":null,"message":null}' };
      },
  };
});
vi.mock('../src/server.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server.ts')>();
  return { ...actual, createApiServer: vi.fn(actual.createApiServer) };
});

const DB = 'postgres://spur_app:aws-wiring-pw@127.0.0.1:1/spur';
/** The `aws` variables the API reads for its channel clients; placeholders, not secrets. */
const AWS = {
  SPUR_RUNTIME: 'aws',
  SPUR_OIDC_ISSUER: 'https://idp.example/pool',
  SPUR_AWS_REGION: 'eu-west-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_DEPLOYMENT_BUCKETS: 'spur-test-as2',
};

const apis: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
});

function build(source: Record<string, string>, options?: Parameters<typeof buildApi>[3]) {
  const api = buildApi(
    { SPUR_DATABASE_URL: DB, ...source },
    captureLogger(),
    createAdapters('memory', {}),
    options,
  );
  apis.push(api);
  return api;
}
const passedRegistry = () => vi.mocked(registryModule.apiChannelRegistry).mock.calls.at(-1)?.[0];
const passedSources = () => vi.mocked(sourcesModule.realSources).mock.calls.at(-1)?.[0];
const passedServer = () => vi.mocked(serverModule.createApiServer).mock.calls.at(-1)?.[0];

describe('WP-604b AC8 the API aws build passes the aws channel clients (Q-666)', () => {
  it('Q-666 REQ-SEC-012 AC8 s3 gets the AWS SDK factory without the endpoint override', () => {
    build(AWS);
    const s3 = passedRegistry()?.s3;
    expect(s3?.allowEndpointOverride).toBeUndefined();
    expect(s3?.requireCredentials).toBe(true);
    expect(s3?.deploymentBuckets).toEqual(['spur-test-payloads', 'spur-test-as2']);
    const client = s3?.clientFactory({ region: 'eu-west-1', forcePathStyle: false });
    expect(client).toBeInstanceOf(AwsS3ChannelClient);
  });

  it('Q-666 AC8 as2 gets AwsAs2TransferTransport on the payload bucket, with no stub inbox', async () => {
    const sent: unknown[] = [];
    const as2Client = {
      send: async (command: unknown) => {
        sent.push(command);
        return { Connector: { ConnectorId: 'c-0123456789abcdef0', Url: 'https://p.example' } };
      },
    };
    const clients = registryModule.apiChannelClients('aws', {
      as2StubRoot: '/unused',
      adapters: createAdapters('memory', {}),
      logger: captureLogger(),
      aws: {
        region: 'eu-west-1',
        payloadBucket: 'spur-test-payloads',
        deploymentBuckets: [],
        transferEnabled: true,
      },
      as2Client,
    });
    if ('unavailable' in clients.as2) throw new Error('as2 should be available');
    expect(clients.as2.inbox).toBeUndefined();
    await clients.as2.transport.describeConnector('c-0123456789abcdef0');
    expect((sent[0] as object).constructor.name).toBe('DescribeConnectorCommand');
  });

  it('WP-844 AC7 the build reads SPUR_TRANSFER_ENABLED: unset, as2 is unavailable; true, it has its transport', () => {
    build(AWS);
    expect(passedRegistry()?.as2).toEqual({ unavailable: AS2_WITHOUT_TRANSFER_MESSAGE });
    build({ ...AWS, SPUR_TRANSFER_ENABLED: 'true' });
    expect(passedRegistry()?.as2).toHaveProperty('transport');
  });

  it('REQ-CON-003 AC1 under aws a missing SPUR_S3_BUCKET stops the API with CONFIG_INVALID', () => {
    const { SPUR_S3_BUCKET: _, ...missing } = AWS;
    expect(() => build(missing)).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});

describe('WP-844 AC7 the API under aws without Transfer Family refuses as2 channels', () => {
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
  function world() {
    const sent: unknown[] = [];
    const adapters = createAdapters('memory', {});
    const registry = registryModule.apiChannelRegistry({
      clock: adapters.clock,
      localdir: false,
      destinations: { enforce: true, allowedNetworks: [] },
      ...registryModule.apiChannelClients('aws', {
        as2StubRoot: '/unused',
        adapters,
        logger: captureLogger(),
        aws: {
          region: 'eu-west-1',
          payloadBucket: 'spur-test-payloads',
          deploymentBuckets: [],
          transferEnabled: false,
        },
        as2Client: {
          send: async (command: unknown) => {
            sent.push(command);
            return {};
          },
        },
      }),
    });
    return { registry, sent, adapters };
  }

  it('WP-844 AC7 saving an inbound or outbound as2 channel is CONFIG_INVALID on input.type with the reason', () => {
    const { registry, sent } = world();
    for (const [direction, settings] of [
      ['in', IN],
      ['out', OUT],
    ] as const) {
      expect(
        channelInputErrors(registry, { type: 'as2', direction, settings, filenameTemplate: null }),
      ).toEqual([
        { field: ['input', 'type'], code: 'CONFIG_INVALID', message: AS2_WITHOUT_TRANSFER_MESSAGE },
      ]);
    }
    expect(AS2_WITHOUT_TRANSFER_MESSAGE).toMatch(/Transfer Family/);
    expect(sent).toEqual([]);
  });

  it('WP-844 AC7 testing an existing as2 channel answers CONFIG_INVALID with the reason and never calls Transfer Family', async () => {
    const { registry, sent, adapters } = world();
    for (const [direction, settings] of [
      ['in', IN],
      ['out', OUT],
    ] as const) {
      const channel = {
        id: '0190a8f0-0000-7000-8000-0000000000c1',
        code: `as2-${direction}`,
        name: 'AS2',
        direction,
        type: 'as2',
        settings,
        timezone: 'UTC',
        archive: false,
      } as CompiledChannel;
      const result = await testChannel(channel, {
        registry,
        secrets: new MemorySecretStore(),
        clock: adapters.clock,
      });
      expect(result).toMatchObject({
        ok: false,
        errorCode: 'CONFIG_INVALID',
        message: AS2_WITHOUT_TRANSFER_MESSAGE,
      });
    }
    expect(sent).toEqual([]);
  });

  it('WP-844 AC7 other channel types are checked on their settings as before, not refused by type', () => {
    const { registry } = world();
    const errors = channelInputErrors(registry, {
      type: 'http-in',
      direction: 'in',
      settings: {},
      filenameTemplate: null,
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.map((e) => e.field?.slice(0, 2))).not.toContainEqual(['input', 'type']);
  });
});

describe('WP-604b AC5 the API aws build uses SPUR_CHANNEL_ALLOWED_NETWORKS', () => {
  it('REQ-SEC-012 CR-038 open point 2 AC5 the registry and the sources get the same policy', () => {
    build({ ...AWS, SPUR_CHANNEL_ALLOWED_NETWORKS: '10.20.0.0/16' });
    const policy = { enforce: true, allowedNetworks: ['10.20.0.0/16'] };
    expect(passedRegistry()?.destinations).toEqual(policy);
    expect(passedSources()?.destinations).toEqual(policy);
  });
});

describe('Q-725 the API aws build runs testChannel in the channel function', () => {
  const result: ChannelTestResult = { ok: true, latencyMs: 12, errorCode: null, message: null };

  it('REQ-CH-005 Q-725 under aws the sources get the given channel tester', async () => {
    const tester = vi.fn(async () => result);
    build(AWS, { channelTester: tester });
    const test = passedSources()?.channelTester;
    expect(test).toBeDefined();
    const channel = { id: 'c1' } as CompiledChannel;
    expect(await test?.(channel)).toEqual(result);
    expect(tester).toHaveBeenCalledWith(channel);
  });

  it('REQ-CH-005 Q-725 Q-726 under aws SPUR_CHANNEL_TEST_FUNCTION routes the test to that function', async () => {
    invoked.length = 0;
    build({ ...AWS, SPUR_CHANNEL_TEST_FUNCTION: 'spur-test-channel-test' });
    const channel = {
      id: '0190a8f0-0000-7000-8000-000000000726',
      code: 'P',
      name: 'P',
      direction: 'out',
      type: 'sftp',
      settings: { host: 'partner.example' },
      timezone: 'UTC',
      archive: false,
    } as unknown as CompiledChannel;
    expect(await passedSources()?.channelTester?.(channel)).toEqual({
      ok: true,
      latencyMs: 7,
      errorCode: null,
      message: null,
    });
    expect(invoked).toHaveLength(1);
    expect(invoked[0]).toMatchObject({
      region: 'eu-west-1',
      functionName: 'spur-test-channel-test',
    });
    expect(JSON.parse(invoked[0]?.payload ?? '')).toMatchObject({ channel: { id: channel.id } });
  });

  it('section 4 AC2 under aws an SDK endpoint variable stops the API before any client exists', () => {
    for (const name of ['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3']) {
      const value = 'http://127.0.0.1:1/override';
      let caught: unknown;
      try {
        build({ ...AWS, [name]: value });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'CONFIG_INVALID' });
      expect((caught as Error).message).toContain(name);
      expect((caught as Error).message).not.toContain(value);
    }
  });

  it('REQ-CH-005 Q-725 Q-701 under aws without a tester the test answers CONFIG_INVALID and connects nowhere', async () => {
    build(AWS);
    const test = passedSources()?.channelTester;
    expect(await test?.({ id: 'c1' } as CompiledChannel)).toEqual({
      ok: false,
      latencyMs: null,
      errorCode: 'CONFIG_INVALID',
      message: 'Connection tests are not configured on this server',
    });
  });

  it('REQ-CH-005 AC10 under memory the test runs in the API process, as before', () => {
    build({ SPUR_RUNTIME: 'memory' }, { channelTester: async () => result });
    expect(passedSources()?.channelTester).toBeUndefined();
  });
});

describe('Q-716 presigned uploads under aws carry the staging tag header', () => {
  const meta = { principal: { tenantId: T.acme } } as never;

  it('Q-716 Q-703 under aws with tagging on the upload headers add x-amz-tagging staging', async () => {
    build(AWS);
    const deps = passedServer();
    const uploads = serverModule.blobUploadsSource(
      { presignPut: async () => 'https://s3.example/put' },
      deps?.uploadHeaders,
    );
    const staged = await createStagedUpload(
      { ...(meta as object), clock, sources: { uploads } } as never,
      'inbound',
      'orders.edi',
    );
    expect(staged.headers['x-amz-tagging']).toBe('spur-retention=staging');
    expect(staged.headers['content-type']).toBe('application/octet-stream');
  });

  it('Q-716 AC10 with tagging off, or under memory, the headers are unchanged', () => {
    build({ ...AWS, SPUR_S3_RETENTION_TAGS: 'false' });
    expect(passedServer()?.uploadHeaders).toBeUndefined();
    build({ SPUR_RUNTIME: 'memory' });
    expect(passedServer()?.uploadHeaders).toBeUndefined();
  });
});

describe('Q-704 AC6 an s3 channel naming a deployment bucket, in the API', () => {
  const OWN = ['spur-test-payloads'];
  const policy = { enforce: true, allowedNetworks: [] };

  it('Q-704 REQ-CH-013 AC6 stored settings naming an own bucket are an address issue under aws only', () => {
    expect(channelDestinationIssues(policy, 's3', { bucket: OWN[0] }, OWN)).toEqual([
      { path: ['bucket'], kind: 'address', message: DESTINATION_REFUSED_MESSAGE },
    ]);
    expect(channelDestinationIssues(policy, 's3', { bucket: 'partner-drop' }, OWN)).toEqual([]);
    expect(
      channelDestinationIssues(
        { enforce: false, allowedNetworks: [] },
        's3',
        { bucket: OWN[0] },
        OWN,
      ),
    ).toEqual([]);
  });

  it('Q-704 Q-725 AC6 testChannel on such a stored channel is CHANNEL_UNREACHABLE and invokes nothing', async () => {
    const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
    TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
    const db = {
      transaction: async (fn: (tx: unknown) => unknown) => fn(TX),
    } as unknown as Database;
    const row = {
      id: '0190a8f0-0000-7000-8000-000000000704',
      code: 'OWN',
      name: 'Own bucket',
      direction: 'out',
      type: 's3',
      settings: { bucket: OWN[0] },
      timezone: 'UTC',
      archive: false,
      secretRef: null,
      scheduleCron: null,
      filenameTemplate: null,
      active: true,
    } as unknown as ChannelRow;
    const repo = { getMany: async () => [row] } as unknown as ChannelsRepository;
    const tester = vi.fn(async () => ({ ok: true, latencyMs: 1, errorCode: null, message: null }));
    const source = databaseChannelsSource(
      {
        db,
        clock,
        publisher: { compile: async () => {}, publish: async () => {} },
        channels: repo,
        registry: registryModule.apiChannelRegistry({
          ...registryModule.apiChannelClients('memory', {
            as2StubRoot: '/unused',
            adapters: createAdapters('memory', {}),
            logger: captureLogger(),
          }),
          clock,
          localdir: false,
          destinations: policy,
        }),
        secrets: new MemorySecretStore(),
        egressAddresses: [],
        destinations: policy,
        deploymentBuckets: OWN,
        tester,
      },
      T.acme,
    );
    expect(await source.test(row.id)).toEqual({
      ok: false,
      latencyMs: null,
      errorCode: 'CHANNEL_UNREACHABLE',
      message: DESTINATION_REFUSED_MESSAGE,
    });
    expect(tester).not.toHaveBeenCalled();
    // A partner bucket goes to the tester.
    row.settings = { bucket: 'partner-drop' } as ChannelRow['settings'];
    expect(await source.test(row.id)).toMatchObject({ ok: true });
    expect(tester).toHaveBeenCalledTimes(1);
  });
});
