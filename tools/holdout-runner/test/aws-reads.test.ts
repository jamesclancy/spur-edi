import { readFile, writeFile } from 'node:fs/promises';
import { TestClock } from '@spur/adapters-local';
import { MemoryS3Server } from '@spur/channels/testing';
import { buildBundleArchive } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { type ActionStep, performAction } from '../src/actions.ts';
import { parseTargetConfig } from '../src/aws/config.ts';
import { apiChannelHealth, apiRuns } from '../src/aws/reads.ts';
import { awsTwinDrivers, awsTwinValues, createAwsTarget } from '../src/aws/target.ts';
import { cannotRun } from '../src/capabilities.ts';
import { ACTION_DOCUMENTS, DOCUMENTS, PERSISTED, persistedManifest } from '../src/documents.ts';
import { availableOnAws, type FaultStep } from '../src/faults.ts';
import { type ApiClient, graphqlAnswer } from '../src/local/api.ts';
import { s3ArchiveStore, scopedArchiveStore } from '../src/local/archives.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { createS3Driver } from '../src/local/twins/s3.ts';
import { loadScenario } from '../src/manifest.ts';
import { type Session, SetupError } from '../src/target.ts';
import { tempRoot, v2, writeScenario } from './helpers.ts';

// WP-608g unit tests: what `--target aws` now runs (status faults, actions as persisted
// documents, runs, channel health, archives and the `s3` twin), with fake API clients, a fake
// fetch and the memory S3 server. The stand-in proofs are in aws-target.int.test.ts.

const BASE = {
  apiUrl: 'https://api.staging.example.test/graphql',
  migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
  runnerEmail: 'holdout-runner@example.test',
};
const config = (over: Record<string, unknown> = {}) =>
  parseTargetConfig(JSON.stringify({ ...BASE, twins: {}, ...over }));

/** An ApiClient answering each operation from `data`, recording what was asked. */
function fakeClient(data: Record<string, (variables: Record<string, unknown>) => unknown>) {
  const asked: { op: string; variables: Record<string, unknown> }[] = [];
  const client: ApiClient = {
    async request<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>) {
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
      asked.push({ op, variables });
      const make = data[op];
      if (make === undefined) throw new SetupError(`${op} failed (NOPE)`);
      return schema.parse(make(variables));
    },
  };
  return { client, asked };
}

describe('WP-608g status faults on aws (CR-065 section 2)', () => {
  const fault = (over: Partial<FaultStep>) =>
    ({ do: 'fault', fault: 'channel', channel: 'post', ...over }) as FaultStep;

  it('WP-608g AC2 CR-065 section 2 status and clear on an http-out channel run on aws; slow, down, cut, mdn and worker faults do not', () => {
    expect(availableOnAws(fault({ mode: 'status', status: 503, times: 2 }), 'http-out')).toBe(true);
    expect(availableOnAws(fault({ mode: 'clear' }), 'http-out')).toBe(true);
    expect(availableOnAws(fault({ mode: 'status', status: 400 }))).toBe(true);
    for (const mode of ['slow', 'down', 'cut', 'mdn'] as const) {
      expect(availableOnAws(fault({ mode }), 'http-out'), mode).toBe(false);
    }
    expect(availableOnAws(fault({ mode: 'clear' }), 'sftp')).toBe(false);
    expect(availableOnAws(fault({ mode: 'status' }), '')).toBe(false);
    expect(availableOnAws({ do: 'fault', fault: 'worker', state: 'stopped' } as FaultStep)).toBe(
      false,
    );
  });

  /** A scenario whose bundle has `post` (http-out) and `in` (sftp), with the given steps. */
  async function scenarioWith(steps: unknown[]) {
    const root = await tempRoot();
    const folder = await writeScenario(
      root,
      'faults',
      v2({
        // Proxy faults need the sftp channel bound through the proxy tokens (WP-314n).
        channels: { in: { settings: { host: '{twin.host}', port: '{twin.port}' } } },
        steps: [{ do: 'drop', channel: 'in', file: 'inbound/orders.edi' }, ...steps],
      }),
    );
    const channel = (code: string, type: string, direction: string) => ({
      code,
      type,
      name: code,
      direction,
      settings: {},
    });
    const none = { partners: [], partnerGroups: [], envelopeProfiles: [], routes: [], rules: [] };
    const bundle = buildBundleArchive(
      {
        ...none,
        grammars: [],
        mappings: [],
        codeLists: [],
        channels: [channel('in', 'sftp', 'in'), channel('post', 'http-out', 'out')],
      },
      {
        bundleId: '0190a8f0-0000-7000-8000-000000000008',
        sourceTenant: 't',
        sourceEnv: 'dev',
        exportedAt: '2026-12-27T00:00:00.000Z',
        scope: 'all',
      },
    ).bytes;
    await writeFile(`${folder}/bundle.zip`, bundle);
    return loadScenario(folder, 'A');
  }

  it('WP-608g AC2 the capability table passes status faults on http-out and names every other fault, clock and housekeeping step', async () => {
    const target = createAwsTarget({
      config: config({
        twins: {
          http: { url: 'https://twin.staging.example.test' },
          sftp: { host: 'sftp.staging.example.test', port: 22 },
        },
      }),
      invoke: async () => ({ payload: '{}' }),
    });
    const target2 = { kind: 'aws' as const, profile: target.profile };
    const ok = await scenarioWith([
      { do: 'fault', fault: 'channel', channel: 'post', mode: 'status', status: 503, times: 2 },
      { do: 'fault', fault: 'channel', channel: 'post', mode: 'clear' },
    ]);
    expect(await cannotRun(ok, ['in'], target2)).toEqual([]);
    const refused = await scenarioWith([
      { do: 'fault', fault: 'channel', channel: 'in', mode: 'down' },
      { do: 'fault', fault: 'channel', channel: 'in', mode: 'slow', latencyMs: 10 },
      { do: 'fault', fault: 'channel', channel: 'in', mode: 'cut', afterBytes: 1 },
      { do: 'fault', fault: 'channel', channel: 'in', mode: 'clear' },
      { do: 'fault', fault: 'worker', state: 'stopped' },
      { do: 'clock', advanceSeconds: 60 },
      { do: 'housekeeping' },
    ]);
    expect(await cannotRun(refused, ['in'], target2)).toEqual(
      [2, 3, 4, 5, 6, 7, 8].map(
        (n) =>
          `step ${n} (${n === 7 ? 'clock' : n === 8 ? 'housekeeping' : 'fault'}): not available on target aws`,
      ),
    );
  });
});

describe('WP-608g operator actions as persisted documents (CR-065 recorded decision)', () => {
  it('WP-608g AC3 REQ-API-006 every document the aws target can send, the action documents too, is in the committed persisted-documents.json', async () => {
    const committed = JSON.parse(
      await readFile(new URL('../persisted-documents.json', import.meta.url), 'utf8'),
    ) as Record<string, string>;
    // On a difference: pnpm --filter @spur/holdout-runner manifest:update
    expect(committed).toEqual(persistedManifest());
    const listed = new Set(Object.values(committed));
    for (const text of [...DOCUMENTS, ...ACTION_DOCUMENTS]) expect(listed.has(text)).toBe(true);
    // Q-882: all seven actions and their lookups.
    const ops = ACTION_DOCUMENTS.map((t) => /(?:query|mutation)\s+(\w+)/.exec(t)?.[1]);
    expect(ops).toEqual([
      'HoldoutRetry',
      'HoldoutReprocess',
      'HoldoutResend',
      'HoldoutDiscard',
      'HoldoutRunRoute',
      'HoldoutPublish',
      'HoldoutTestChannel',
      'HoldoutActionRun',
      'HoldoutRoutes',
      'HoldoutMappings',
      'HoldoutChannelIds',
    ]);
  });

  it('WP-608g AC3 REQ-API-009 Q-882 each of the seven actions is sent by id only; a document outside the manifest is refused before any request', async () => {
    const MANIFEST = persistedManifest();
    const sent: Record<string, unknown>[] = [];
    const answers: Record<string, unknown> = {
      HoldoutRetry: { retryArtifacts: { run: { id: 'r', status: 'OK' }, errors: [] } },
      HoldoutReprocess: { reprocessArtifacts: { run: { id: 'r', status: 'RUNNING' }, errors: [] } },
      HoldoutResend: { resendArtifacts: { run: { id: 'r', status: 'OK' }, errors: [] } },
      HoldoutDiscard: { discardArtifacts: { affected: 1, errors: [] } },
      HoldoutRunRoute: { runRoute: { run: { id: 'r', status: 'OK' }, errors: [] } },
      HoldoutPublish: { publishMapping: { mapping: { id: 'm' }, errors: [] } },
      HoldoutTestChannel: { testChannel: { ok: true, errorCode: null } },
      HoldoutActionRun: { run: { id: 'r', status: 'OK' } },
      HoldoutRoutes: { routes: [{ id: 'r1', code: 'route' }] },
      HoldoutMappings: { mappings: [{ id: 'm1', code: 'map' }] },
      HoldoutChannelIds: { channels: [{ id: 'c1', code: 'out' }] },
    };
    const fetchFn = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      const text = MANIFEST[String(body.documentId)] ?? '';
      const op = /(?:query|mutation)\s+(\w+)/.exec(text)?.[1] ?? '';
      return Response.json({ data: answers[op] ?? null });
    };
    const session = {
      tenantId: 't',
      artifacts: async () => [{ id: 'a1', kind: 'file', stage: 'delivered', status: 'error' }],
      graphql: (_role: string, query: string, variables: Record<string, unknown>) =>
        graphqlAnswer(
          'https://api.example.test/graphql',
          'k',
          query,
          variables,
          fetchFn,
          PERSISTED,
        ),
    } as unknown as Session;
    const env = {
      session,
      now: () => 0,
      sleep: async () => {},
      pollMs: 1,
      deadline: 1_000,
      resolve: (m: never) => m,
    };
    const match = { match: { kind: 'file' } };
    const steps = [
      { action: 'retry', target: match },
      { action: 'reprocess', target: match },
      { action: 'resend', target: match, channel: 'out' },
      { action: 'discard', target: match, reason: 'synthetic' },
      { action: 'runRoute', target: { route: 'route' } },
      { action: 'publishMapping', target: { mapping: 'map' } },
      { action: 'testChannel', target: { channel: 'out' } },
    ];
    for (const step of steps) {
      const outcome = await performAction(env, { do: 'action', ...step } as unknown as ActionStep);
      expect(outcome, step.action).toEqual({ kind: 'ok' });
    }
    expect(sent.length).toBeGreaterThanOrEqual(steps.length);
    for (const body of sent) {
      expect(body.query).toBeUndefined();
      expect(MANIFEST[String(body.documentId)]).toBeDefined();
    }
    await expect(
      graphqlAnswer('https://x.test', 'k', 'query Other { me { id } }', {}, fetchFn, PERSISTED),
    ).rejects.toThrow('Other is not a persisted document of the runner');
    expect(sent.length).toBeGreaterThanOrEqual(steps.length);
  });
});

describe('WP-608g runs and channel health through the API (CR-065 section 6)', () => {
  it('WP-608g AC4 REQ-API-011 runs are paged from one day before the scenario start and mapped to trigger, status and route code', async () => {
    const node = (trigger: string, status: string, code?: string) => ({
      node: { trigger, status, route: code === undefined ? null : { code } },
    });
    const { client, asked } = fakeClient({
      HoldoutRuns: (v) =>
        v.after === undefined
          ? {
              runs: {
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
                edges: [node('SCHEDULE', 'OK', 'demo-route'), node('EVENT', 'ERROR')],
              },
            }
          : {
              runs: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [node('RETRY', 'RUNNING', 'demo-route')],
              },
            },
    });
    const start = Date.parse('2026-12-27T10:00:00.000Z');
    expect(await apiRuns(client, start)()).toEqual([
      { trigger: 'schedule', status: 'ok', route: 'demo-route' },
      { trigger: 'event', status: 'error' },
      { trigger: 'retry', status: 'running', route: 'demo-route' },
    ]);
    expect(asked).toEqual([
      { op: 'HoldoutRuns', variables: { filter: { from: '2026-12-26T10:00:00.000Z' } } },
      {
        op: 'HoldoutRuns',
        variables: { filter: { from: '2026-12-26T10:00:00.000Z' }, after: 'c1' },
      },
    ]);
  });

  it('WP-608g AC5 REQ-CH-011 channel health is read from consecutiveFailures, lastSuccessAt and lastErrorCode of the channels document', async () => {
    const { client } = fakeClient({
      HoldoutChannels: () => ({
        channels: [
          {
            id: 'c1',
            lastSuccessAt: null,
            consecutiveFailures: 3,
            lastErrorCode: 'CHANNEL_AUTH',
          },
          {
            id: 'c2',
            lastSuccessAt: '2026-12-27T10:00:00Z',
            consecutiveFailures: 0,
            lastErrorCode: null,
          },
        ],
      }),
    });
    expect(await apiChannelHealth(client)(['c1', 'c2'])).toEqual({
      c1: {
        consecutiveFailures: 3,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCode: 'CHANNEL_AUTH',
      },
      c2: {
        consecutiveFailures: 0,
        lastSuccessAt: '2026-12-27T10:00:00Z',
        lastFailureAt: null,
        lastErrorCode: null,
      },
    });
    expect(await apiChannelHealth(client)(['c2'])).not.toHaveProperty('c1');
  });
});

const clock = new TestClock(new Date('2026-12-27T00:00:00Z'));

describe('WP-608g archives on aws (CR-065 decision point 3)', () => {
  it('WP-608g AC6 REQ-SEC-001 REQ-CH-012 the archive store refuses any key outside the scenario tenant prefix of the channel, naming no key', async () => {
    const server = new MemoryS3Server({ clock });
    server.createBucket('spur-staging-payload');
    const mine = 't/tenant-a/archive/chan-1/2026/12/';
    server.putObject('spur-staging-payload', `${mine}orders.edi`, Buffer.from('mine'));
    server.putObject(
      'spur-staging-payload',
      't/tenant-b/archive/chan-1/2026/12/x.edi',
      Buffer.from('b'),
    );
    const store = s3ArchiveStore(
      server.factory,
      { region: 'eu-west-1', forcePathStyle: false },
      'spur-staging-payload',
    );
    const scoped = scopedArchiveStore(store, 't/tenant-a/archive/chan-1/');
    expect(await scoped.list(mine)).toEqual([`${mine}orders.edi`]);
    expect(Buffer.from(await scoped.read(`${mine}orders.edi`)).toString()).toBe('mine');
    for (const key of [
      't/tenant-b/archive/chan-1/2026/12/',
      't/tenant-a/archive/chan-2/2026/12/',
      't/tenant-a/archive/',
      't/tenant-a/archive/chan-1/../../../tenant-b/archive/chan-1/2026/12/',
    ]) {
      const refusal = await scoped.list(key).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(SetupError);
      expect(String((refusal as Error).message)).not.toMatch(/tenant-|chan-|\.\./);
    }
    await expect(scoped.read('t/tenant-b/archive/chan-1/2026/12/x.edi')).rejects.toThrow(
      "an archive key outside the scenario tenant's prefix",
    );
    // A store answering keys it was not asked for is refused too.
    const leaky = scopedArchiveStore(
      { list: async () => ['t/tenant-b/archive/chan-1/x'], read: async () => new Uint8Array() },
      't/tenant-a/archive/chan-1/',
    );
    await expect(leaky.list(mine)).rejects.toThrow(SetupError);
  });

  it('WP-608g deliverable 5 Q-690 archives and twins.s3 take a bucket and region; a production bucket is refused', () => {
    const parsed = config({
      archives: { bucket: 'spur-staging-payload', region: 'eu-west-1' },
      twins: { s3: { bucket: 'spur-staging-twin', region: 'eu-west-1' } },
    });
    expect(parsed.archives).toEqual({ bucket: 'spur-staging-payload', region: 'eu-west-1' });
    expect(awsTwinValues(parsed, {}).s3).toEqual({
      bucket: 'spur-staging-twin',
      region: 'eu-west-1',
    });
    expect(() =>
      config({ archives: { bucket: 'spur-prod-payload', region: 'eu-west-1' } }),
    ).toThrow('archives.bucket: names a production bucket');
    expect(() =>
      config({ twins: { s3: { bucket: 'spur-production-twin', region: 'eu-west-1' } } }),
    ).toThrow('twins.s3.bucket: names a production bucket');
    expect(() => config({ archives: { bucket: 'x', region: 'eu-west-1', key: 'k' } })).toThrow(
      'Invalid target config',
    );
  });
});

describe('WP-608g the s3 twin on aws (CR-065 section 3)', () => {
  const TOKEN = 'b608g-scenario-1234';
  const channel = (settings: Record<string, unknown>): TwinChannel => ({
    id: 'c1',
    code: 's3-in',
    direction: 'in',
    type: 's3',
    settings,
  });

  it('WP-608g AC7 the s3 twin uses the config bucket with the default credential chain and keys under the scenario prefix only', async () => {
    const server = new MemoryS3Server({ clock });
    server.createBucket('spur-staging-twin');
    const target = config({ twins: { s3: { bucket: 'spur-staging-twin', region: 'eu-west-1' } } });
    const factory = awsTwinDrivers(target, undefined, server.factory).s3;
    const driver = factory?.({ scenario: TOKEN });
    if (driver === undefined) throw new Error('no s3 driver');
    const bound = channel({ bucket: 'spur-staging-twin', prefix: `${TOKEN}/in/` });
    expect(driver.tokens?.(channel({ bucket: 'from-bundle' }))).toEqual({
      bucket: 'spur-staging-twin',
      region: 'eu-west-1',
    });
    await driver.prepare(bound, {});
    await driver.drop(bound, {}, 'orders.edi', Buffer.from('x'));
    expect(server.readObject('spur-staging-twin', `${TOKEN}/in/orders.edi`)).toBeDefined();
    expect(await driver.listFolder?.(bound, {})).toEqual(['orders.edi']);
    await driver.clean(bound, {});
    expect(server.buckets.get('spur-staging-twin')?.size).toBe(0);
    // No endpoint and no static keys: the operator's default chain signs.
    expect(
      server.configs.every((c) => c.endpoint === undefined && c.credentials === undefined),
    ).toBe(true);
  });

  it('WP-608g AC7 CR-065 section 3 a prefix without the scenario token, or another bucket, fails naming the channel only', async () => {
    const server = new MemoryS3Server({ clock });
    server.createBucket('spur-staging-twin');
    server.putObject('spur-staging-twin', 'shared/in/other.edi', Buffer.from('other'));
    const driver = createS3Driver({
      clientFactory: server.factory,
      remote: { bucket: 'spur-staging-twin', region: 'eu-west-1', scenario: TOKEN },
    });
    const noToken = channel({ bucket: 'spur-staging-twin', prefix: 'shared/in/' });
    const works: (() => unknown)[] = [
      () => driver.claimKey(noToken, {}),
      () => driver.clean(noToken, {}),
      () => driver.drop(noToken, {}, 'x.edi', Buffer.from('x')),
      () =>
        driver.listFolder?.(
          channel({ bucket: 'spur-staging-twin', prefix: `${TOKEN}/` }),
          {},
          'shared/',
        ),
    ];
    for (const work of works) {
      const error = await Promise.resolve()
        .then(work)
        .catch((e: unknown) => e);
      expect(String((error as Error).message)).toContain('s3-in');
      expect(String((error as Error).message)).toContain('scenario token');
      expect(String((error as Error).message)).not.toContain('shared');
    }
    expect(server.readObject('spur-staging-twin', 'shared/in/other.edi')).toBeDefined();
    expect(() =>
      driver.claimKey(channel({ bucket: 'someone-else', prefix: `${TOKEN}/` }), {}),
    ).toThrow('the bucket is not the twin bucket of the target config');
    // Without a scenario token every prefix is refused.
    const blank = createS3Driver({
      clientFactory: server.factory,
      remote: { bucket: 'spur-staging-twin', region: 'eu-west-1', scenario: '' },
    });
    expect(() =>
      blank.claimKey(channel({ bucket: 'spur-staging-twin', prefix: 'a/' }), {}),
    ).toThrow('scenario token');
  });

  it('WP-608g AC7 an aws target built without an S3 client fails the scenario that needs one, never another endpoint', async () => {
    const target = config({ twins: { s3: { bucket: 'spur-staging-twin', region: 'eu-west-1' } } });
    const driver = awsTwinDrivers(target).s3?.({ scenario: TOKEN });
    const bound = channel({ bucket: 'spur-staging-twin', prefix: `${TOKEN}/` });
    await expect(driver?.drop(bound, {}, 'x', Buffer.from('x'))).rejects.toThrow(
      'the aws target has no S3 client',
    );
  });
});
