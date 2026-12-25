import { randomUUID } from 'node:crypto';
import { type AddressInfo, createServer, type Server } from 'node:net';
import {
  DESTINATION_REFUSED_MESSAGE,
  type DestinationResolver,
  destinationPolicyFor,
} from '@spur/channels';
import { type BundleEntities, createBundlesRepository, withTenant } from '@spur/db';
import { channel } from '@spur/db/schema';
import { buildBundleArchive } from '@spur/domain';
import { configDiff, diffHashOf } from '@spur/graphql';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { parseApiEnv } from '../src/config.ts';
import { type ConfigEnv, headersFor, probes, startConfigEnv, T } from './config-env.ts';
import { gql } from './fakes.ts';

// WP-531: the destination policy as the API builds it under SPUR_RUNTIME=aws (and under memory,
// for AC5), on the memory adapter set and Testcontainers Postgres. No AWS adapter is needed:
// only the policy is as under `aws`. Names resolve through an injected resolver.
const env = inject('env');
const as = headersFor(env);

const resolve: DestinationResolver = async (hostname) => {
  const table: Record<string, string> = {
    'internal.partner.test': '10.0.0.5',
    'loop.partner.test': '127.0.0.1',
  };
  const address = table[hostname];
  if (address === undefined) {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
  }
  return [{ address, family: 4 }];
};

/** The policy exactly as buildApi derives it from the environment. */
const policyFrom = (source: Record<string, string>) => {
  // WP-535: under aws the OIDC issuer must be https.
  const parsed = parseApiEnv({
    SPUR_DATABASE_URL: 'postgres://unused/spur',
    SPUR_OIDC_ISSUER: 'https://idp.example/pool',
    ...source,
  });
  return destinationPolicyFor(parsed.SPUR_RUNTIME, parsed.SPUR_CHANNEL_ALLOWED_NETWORKS);
};

/** A loopback TCP listener that counts connections and closes each one. */
async function listener(): Promise<{ port: number; count(): number; close(): Promise<void> }> {
  let connections = 0;
  const server: Server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    count: () => connections,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

const HOST_KEYS = [`SHA256:${'A'.repeat(43)}`];
const sftpSettings = (host: string, port = 22) => ({
  host,
  port,
  username: 'spur',
  hostKeys: HOST_KEYS,
  outboundPath: '/upload',
});

const TEST = 'mutation ($id: ID!) { testChannel(id: $id) { ok latencyMs errorCode message } }';
const UPSERT = `mutation ($input: ChannelInput!) {
  upsertChannel(input: $input) { channel { id } errors { field code message } }
}`;
const SET_SECRET =
  'mutation ($id: ID!, $s: JSON!) { setChannelSecret(channelId: $id, secret: $s) { errors { code } } }';

let aws: ConfigEnv;
let memory: ConfigEnv;
let remote: Awaited<ReturnType<typeof listener>>;

beforeAll(async () => {
  [aws, memory, remote] = await Promise.all([
    startConfigEnv(env, 'spur_wp531_aws', undefined, {
      destinations: policyFrom({ SPUR_RUNTIME: 'aws' }),
      resolve,
    }),
    startConfigEnv(env, 'spur_wp531_mem', undefined, {
      destinations: policyFrom({ SPUR_RUNTIME: 'memory' }),
      resolve,
    }),
    listener(),
  ]);
});
afterAll(async () => {
  await Promise.all([aws?.close(), memory?.close(), remote?.close()]);
});

/** Seeds a channel directly, as if it had been saved before the policy was on. */
async function seeded(
  ctx: ConfigEnv,
  type: string,
  settings: Record<string, unknown>,
): Promise<string> {
  const id = randomUUID();
  await withTenant(ctx.owner.db, T.acme, (tx) =>
    tx.insert(channel).values({
      id,
      tenantId: T.acme,
      code: `WP531-${randomUUID()}`,
      name: 'Seeded',
      direction: 'out',
      type,
      settings,
      timezone: 'UTC',
      archive: false,
      active: true,
    }),
  );
  if (type === 'sftp') {
    await gql(ctx.yoga, SET_SECRET, await as('admin'), { id, s: { password: 'pw-not-used' } });
  }
  return id;
}

const testOf = async (ctx: ConfigEnv, id: string) =>
  (await gql(ctx.yoga, TEST, await as('developer'), { id })).body.data.testChannel as {
    ok: boolean;
    latencyMs: number | null;
    errorCode: string | null;
    message: string | null;
  };

const answer = (r: { ok: boolean; errorCode: string | null; message: string | null }) => ({
  ok: r.ok,
  errorCode: r.errorCode,
  message: r.message,
});
const REFUSED = {
  ok: false,
  errorCode: 'CHANNEL_UNREACHABLE',
  message: DESTINATION_REFUSED_MESSAGE,
};

describe('WP-531 testChannel under SPUR_RUNTIME=aws', () => {
  it('CR-038 REQ-CH-005 REQ-SEC-012 AC1 testChannel answers the same for every refused address', async () => {
    const before = remote.count();
    const ids = [
      await seeded(aws, 'http-out', { url: `https://127.0.0.1:${remote.port}/in` }),
      await seeded(aws, 'sftp', sftpSettings('10.0.0.5')),
      await seeded(aws, 'http-out', { url: 'https://169.254.169.254/' }),
      // Names that resolve to refused addresses are refused at connect time.
      await seeded(aws, 'http-out', { url: `https://loop.partner.test:${remote.port}/in` }),
      await seeded(aws, 'sftp', sftpSettings('internal.partner.test')),
    ];
    const results = [];
    for (const id of ids) results.push(await testOf(aws, id));
    expect(results.map(answer)).toEqual(ids.map(() => REFUSED));
    expect(JSON.stringify(results)).not.toMatch(/127\.0\.0\.1|10\.0\.0\.5|169\.254|partner\.test/);
    expect(JSON.stringify(aws.logger.lines)).not.toMatch(
      /127\.0\.0\.1|10\.0\.0\.5|169\.254|partner\.test/,
    );
    expect(remote.count()).toBe(before);
  });

  it('CR-038 REQ-CH-009 SPEC-Q-585 AC1 stored http:// is CONFIG_INVALID before any connection', async () => {
    const before = remote.count();
    const id = await seeded(aws, 'http-out', { url: `http://127.0.0.1:${remote.port}/in` });
    const result = await testOf(aws, id);
    expect(answer(result)).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    expect(JSON.stringify(result)).not.toContain('127.0.0.1');
    expect(remote.count()).toBe(before);
  });

  it('CR-038 Q-465 SPEC-Q-585 stored http:// with a refused literal token URL stays CONFIG_INVALID', async () => {
    const id = await seeded(aws, 'http-out', {
      url: `http://127.0.0.1:${remote.port}/in`,
      auth: { kind: 'oauth2ClientCredentials', authUrl: 'https://10.0.0.5/token', scopes: [] },
    });
    const result = await testOf(aws, id);
    expect(answer(result)).toMatchObject({ ok: false, errorCode: 'CONFIG_INVALID' });
    expect(JSON.stringify(result)).not.toMatch(/127\.0\.0\.1|10\.0\.0\.5/);
  });

  it('Q-573 REQ-CH-005 REQ-CON-008 AC9 a host name that does not resolve answers exactly as a refused address', async () => {
    const ids = [
      await seeded(aws, 'sftp', sftpSettings('no-such-host.partner.test')),
      await seeded(aws, 'http-out', { url: 'https://no-such-host.partner.test/in' }),
    ];
    const results = [];
    for (const id of ids) results.push(await testOf(aws, id));
    expect(results.map(answer)).toEqual([REFUSED, REFUSED]);
    expect(JSON.stringify(results)).not.toContain('no-such-host');
    expect(JSON.stringify(aws.logger.lines)).not.toContain('no-such-host');
  });
});

describe('WP-531 saving channels under SPUR_RUNTIME=aws', () => {
  const { rows } = probes(() => aws);
  const counts = async () => [
    Number((await rows(T.acme, sql`select count(*) as n from channel`))[0]?.n),
    Number((await rows(T.acme, sql`select count(*) as n from audit_event`))[0]?.n),
  ];

  it.each([
    ['http-out', { url: 'http://partner.example/' }, ['input', 'settings', 'url']],
    ['sftp', sftpSettings('192.168.1.10'), ['input', 'settings', 'host']],
  ] as const)(
    'CR-038 REQ-CH-013 REQ-API-004 AC2 upsertChannel refuses %s settings with CONFIG_INVALID on the field',
    async (type, settings, field) => {
      const before = await counts();
      const { body } = await gql(aws.yoga, UPSERT, await as('developer'), {
        input: { code: `WP531-${randomUUID()}`, name: 'Refused', direction: 'OUT', type, settings },
      });
      expect(body.data.upsertChannel.channel).toBeNull();
      expect(body.data.upsertChannel.errors).toEqual([
        { field, code: 'CONFIG_INVALID', message: expect.any(String) },
      ]);
      expect(JSON.stringify(body)).not.toMatch(/192\.168\.1\.10/);
      expect(await counts()).toEqual(before);
    },
  );

  it('CR-038 REQ-CH-013 AC6 a bundle channel with a literal private host is refused on that channel', async () => {
    const entities: BundleEntities = {
      partners: [],
      partnerGroups: [],
      envelopeProfiles: [],
      channels: [
        {
          code: 'BUNDLED-SFTP',
          name: 'Bundled',
          direction: 'out',
          type: 'sftp',
          settings: sftpSettings('192.168.1.10'),
          scheduleCron: null,
          timezone: 'UTC',
          filenameTemplate: null,
          archive: false,
          active: true,
        },
      ] as unknown as BundleEntities['channels'],
      routes: [],
      rules: [],
      grammars: [],
      mappings: [],
      codeLists: [],
    };
    const { bytes } = buildBundleArchive(entities, {
      bundleId: randomUUID(),
      sourceTenant: 'acme',
      sourceEnv: 'test',
      exportedAt: new Date().toISOString(),
      scope: 'selected',
    });
    const key = await probes(() => aws).stage(T.acme, 'config_bundle', bytes);
    const target = await withTenant(aws.app.db, T.acme, (tx) =>
      createBundlesRepository().readConfig(tx, T.acme, {
        all: true,
        partnerIds: [],
        channelIds: [],
        routeIds: [],
        ruleIds: [],
        grammarIds: [],
        mappingIds: [],
        codeListIds: [],
      }),
    );
    if (!target.ok) throw new Error('readConfig failed');
    const hash = diffHashOf(configDiff(entities, target.entities, 'selected'));
    const before = await counts();
    const admin = await as('admin');
    const preview = await gql(
      aws.yoga,
      'mutation ($k: String!) { previewConfigImport(uploadKey: $k) { diffHash } }',
      admin,
      { k: key },
    );
    expect(preview.body.errors).toMatchObject([
      {
        message: expect.stringContaining('channels BUNDLED-SFTP settings.host'),
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ]);
    const apply = await gql(
      aws.yoga,
      `mutation ($k: String!, $h: String!) {
        applyConfigImport(uploadKey: $k, expectedDiffHash: $h) { run { id } errors { field code message } }
      }`,
      admin,
      { k: key, h: hash },
    );
    expect(apply.body.data.applyConfigImport).toEqual({
      run: null,
      errors: [
        {
          field: ['uploadKey'],
          code: 'CONFIG_INVALID',
          message: expect.stringContaining('channels BUNDLED-SFTP settings.host'),
        },
      ],
    });
    expect(JSON.stringify([preview.body, apply.body])).not.toContain('192.168.1.10');
    expect(await counts()).toEqual(before);
  });
});

describe('WP-531 under SPUR_RUNTIME=memory', () => {
  it('CR-038 Compatibility AC5 testChannel still reaches a loopback twin and saves loopback hosts', async () => {
    const before = remote.count();
    const { body } = await gql(memory.yoga, UPSERT, await as('developer'), {
      input: {
        code: `WP531-${randomUUID()}`,
        name: 'Loopback',
        direction: 'OUT',
        type: 'http-out',
        settings: { url: `http://127.0.0.1:${remote.port}/in`, timeoutSeconds: 5 },
      },
    });
    expect(body.data.upsertChannel.errors).toEqual([]);
    const result = await testOf(memory, body.data.upsertChannel.channel.id);
    // The listener closes the socket at once: not refused, but the remote hung up.
    expect(result.message).not.toBe(DESTINATION_REFUSED_MESSAGE);
    expect(remote.count()).toBeGreaterThan(before);
  });
});
