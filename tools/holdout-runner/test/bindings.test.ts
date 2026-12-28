import { access, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TestClock } from '@spur/adapters-local';
import { MemoryS3Server } from '@spur/channels/testing';
import { buildBundleArchive } from '@spur/domain';
import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { replaceTokens, TokenError } from '../src/bindings.ts';
import { FEATURES } from '../src/features.ts';
import { createLocalTarget, type LocalTargetOptions, locationClaims } from '../src/local/target.ts';
import type { TwinChannel, TwinDrivers } from '../src/local/twins/driver.ts';
import { createFtpDriver } from '../src/local/twins/ftp.ts';
import { defaultTwinDrivers } from '../src/local/twins/index.ts';
import { createS3Driver } from '../src/local/twins/s3.ts';
import { createSftpDriver } from '../src/local/twins/sftp.ts';
import { loadScenario, UsageError } from '../src/manifest.ts';
import { runScenario } from '../src/runner.ts';
import { type ChannelBinding, SetupError, type Target } from '../src/target.ts';
import { fakeTarget, tempRoot, v2, writeScenario } from './helpers.ts';
import { abs, MemoryRemote, memoryFtp, memorySftp } from './twin-stubs.ts';

// WP-314g: channel bindings, remote preparation and tenant settings (CR-037 section 5).

const SFTP_HOST = 'sftp.twin.example';
const S3_ENDPOINT = 'http://s3.twin.example:7070';
const BUCKET = 'partner-bucket';

/** A WP-522 bundle archive with these channels (code and type; the rest as the import wants). */
function bundleWith(channels: { code: string; type: string }[]): Uint8Array {
  const empty = {
    partners: [],
    partnerGroups: [],
    envelopeProfiles: [],
    channels: channels.map((c) => ({
      ...c,
      name: c.code,
      direction: 'in',
      settings: {},
      scheduleCron: null,
      timezone: 'UTC',
      filenameTemplate: null,
      archive: false,
      active: true,
    })),
    routes: [],
    rules: [],
    grammars: [],
    mappings: [],
    codeLists: [],
  };
  return buildBundleArchive(empty, {
    bundleId: '0190a8f0-0000-7000-8000-000000000001',
    sourceTenant: 't',
    sourceEnv: 'dev',
    exportedAt: '2026-12-24T00:00:00.000Z',
    scope: 'all',
  }).bytes;
}

/** Writes a format 2 scenario whose bundle has the given channels, and loads it. */
async function load(over: Record<string, unknown>, channels = [{ code: 'in', type: 'sftp' }]) {
  const root = await tempRoot();
  const folder = await writeScenario(root, 'bound', v2(over), { 'remote/left.edi': 'LEFT' });
  await writeFile(join(folder, 'bundle.zip'), bundleWith(channels));
  return loadScenario(folder, 'A');
}

async function loadError(
  over: Record<string, unknown>,
  channels?: { code: string; type: string }[],
) {
  const error = await load(over, channels).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UsageError);
  return (error as Error).message;
}

describe('binding tokens (CR-037 section 5)', () => {
  it('WP-314g AC5 tokens are replaced in every string; a whole-string number token stays a number', () => {
    const values = { '{scenario}': 'orders-1a2b', '{twin.host}': 'twin', '{twin.port}': 2222 };
    expect(
      replaceTokens(
        { inboundPath: '/upload/{scenario}/in', host: '{twin.host}', port: '{twin.port}' },
        values,
      ),
    ).toEqual({ inboundPath: '/upload/orders-1a2b/in', host: 'twin', port: 2222 });
    expect(replaceTokens(['{twin.host}:{twin.port}'], values)).toEqual(['twin:2222']);
    expect(() => replaceTokens('{twin.url}/capture', values)).toThrow(TokenError);
    expect(() => replaceTokens('{twin.url}/capture', values)).toThrow(
      '{twin.url} has no value for this channel',
    );
  });

  it('WP-314g the features of bindings, preparation and tenant settings are implemented', () => {
    expect(FEATURES['tenant.settings']).toBe(true);
    expect(FEATURES['channels settings']).toBe(true);
    expect(FEATURES['channels prepare']).toBe(true);
  });
});

describe('bindings at load (exit 2)', () => {
  it('WP-314g AC5 an unknown token, or a {twin.url} on a type without an HTTP twin, is an invalid scenario', async () => {
    expect(
      await loadError({ channels: { in: { settings: { inboundPath: '/u/{tenant}' } } } }),
    ).toBe('Scenario bound: invalid manifest (channels.in.settings.inboundPath: unknown token)');
    expect(
      await loadError({ channels: { in: { prepare: { folders: ['/u/{scenario}/{x'] } } } }),
    ).toBe('Scenario bound: invalid manifest (channels.in.prepare.folders.0: unknown token)');
    expect(await loadError({ channels: { in: { settings: { url: '{twin.url}/x' } } } })).toBe(
      'Scenario bound: invalid manifest (channels.in: {twin.url} not available for type sftp)',
    );
    expect(
      await loadError({ channels: { in: { settings: { folder: '/d/{twin.host}' } } } }, [
        { code: 'in', type: 'localdir' },
      ]),
    ).toBe(
      'Scenario bound: invalid manifest (channels.in: {twin.host} not available for type localdir)',
    );
    // The tokens each type has are accepted.
    await expect(
      load({ channels: { in: { settings: { url: '{twin.url}/capture/{scenario}' } } } }, [
        { code: 'in', type: 'http-out' },
      ]),
    ).resolves.toMatchObject({ name: 'bound' });
    await expect(
      load({
        channels: {
          in: {
            settings: { host: '{twin.host}', port: '{twin.port}', inboundPath: '/u/{scenario}' },
          },
        },
      }),
    ).resolves.toMatchObject({ name: 'bound' });
  });

  it('WP-314g AC4 REQ-DB-006 a secret-named key in a binding is rejected at load, naming its path only', async () => {
    const message = await loadError({
      channels: { in: { settings: { password: 'hunter2', nested: { privateKey: 'k' } } } },
    });
    expect(message).toBe(
      'Scenario bound: invalid manifest (channels.in.settings.password: secret-named key; secrets go in secrets; channels.in.settings.nested.privateKey: secret-named key; secrets go in secrets)',
    );
    expect(message).not.toContain('hunter2');
  });

  it('WP-314g tenant.settings take only keys of the tenant settings schema', async () => {
    expect(await loadError({ tenant: { settings: { defaultAckSla: 60 } } })).toBe(
      'Scenario bound: invalid manifest (tenant.settings: unknown field defaultAckSla)',
    );
    expect(await loadError({ tenant: { settings: { defaultAckSlaMinutes: 0 } } })).toBe(
      'Scenario bound: invalid manifest (tenant.settings.defaultAckSlaMinutes)',
    );
    await expect(
      load({ tenant: { settings: { defaultAckSlaMinutes: 60 } } }),
    ).resolves.toMatchObject({ name: 'bound' });
  });

  it('WP-314g a bound channel the bundle lacks, a missing prepared file or an unprepared folder is an invalid scenario', async () => {
    expect(await loadError({ channels: { nope: { settings: { inboundPath: '/x' } } } })).toBe(
      'Scenario bound: invalid manifest (channels.nope: names no channel of the bundle)',
    );
    expect(
      await loadError({
        channels: { in: { prepare: { files: [{ file: 'remote/gone.edi', name: 'gone.edi' }] } } },
      }),
    ).toBe('Scenario bound: a file the manifest names is missing');
    expect(
      await loadError({
        channels: {
          in: {
            prepare: {
              folders: ['/u/{scenario}/a'],
              files: [{ file: 'remote/left.edi', name: 'left.edi', folder: '/u/{scenario}/b' }],
            },
          },
        },
      }),
    ).toBe(
      'Scenario bound: invalid manifest (channels.in.prepare.files.0.folder: names no prepared folder)',
    );
  });
});

describe('the runner hands bindings and tenant settings to the target', () => {
  it('WP-314g AC3 tenant settings, bound settings and prepared files reach the setup', async () => {
    const scenario = await load({
      tenant: { settings: { defaultAckSlaMinutes: 60 } },
      channels: {
        in: {
          settings: { inboundPath: '/upload/{scenario}/in' },
          prepare: {
            folders: ['/upload/{scenario}/in'],
            files: [{ file: 'remote/left.edi', name: 'left.edi' }],
          },
        },
      },
    });
    const target = fakeTarget();
    await runScenario(target, scenario, { pollMs: 1 });
    const [setup] = target.setups;
    expect(setup?.tenantSettings).toEqual({ defaultAckSlaMinutes: 60 });
    expect(setup?.channels).toContain('in');
    const binding = setup?.bindings?.in as ChannelBinding;
    expect(binding.settings).toEqual({ inboundPath: '/upload/{scenario}/in' });
    expect(binding.prepare?.folders).toEqual(['/upload/{scenario}/in']);
    expect(binding.prepare?.files.map((f) => [f.name, Buffer.from(f.bytes).toString()])).toEqual([
      ['left.edi', 'LEFT'],
    ]);
  });

  it('WP-314g CR-037 decision point 6 tenant settings fail the setup on target aws', async () => {
    const scenario = await load({ tenant: { settings: { defaultAckSlaMinutes: 60 } } });
    const inner = fakeTarget();
    const aws: Target = { kind: 'aws', open: (s) => inner.open(s), close: () => inner.close() };
    const result = await runScenario(aws, scenario, { pollMs: 1 });
    expect(result).toMatchObject({
      passed: false,
      symptoms: ['setup failed: tenant settings: not available on target aws'],
    });
    expect(inner.setups).toEqual([]);
  });
});

// --- the local target with a fake API --------------------------------------------------------

interface Call {
  op: string;
  variables: Record<string, unknown>;
}

const sftpSettings = (remote: MemoryRemote) => ({
  host: SFTP_HOST,
  port: 2222,
  username: 'spur',
  hostKeys: [remote.fingerprint],
  inboundPath: '/upload/in',
  outboundPath: '/upload/out',
});

/** A fake API whose channels are those given; records calls; upsertChannel echoes the settings. */
function fakeApi(
  channels: (Omit<TwinChannel, 'direction'> & { direction: string })[],
  over: Record<string, (v: Record<string, unknown>) => unknown> = {},
) {
  const calls: Call[] = [];
  const events: string[] = [];
  const answers: Record<string, (v: Record<string, unknown>) => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'uploads/k', url: 'http://blobs/put', headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h1' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r1', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({
      channels: channels.map((c) => ({ ...c, name: `${c.code} name` })),
    }),
    HoldoutBind: (v) => {
      const input = v.input as { settings: Record<string, unknown> };
      return { upsertChannel: { channel: { settings: input.settings }, errors: [] } };
    },
    HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
    ...over,
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'http://blobs/put') return new Response(null, { status: 200 });
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '';
    calls.push({ op, variables: body.variables });
    events.push(op);
    const answer = answers[op];
    if (answer === undefined) return Response.json({ errors: [{ extensions: { code: 'NOPE' } }] });
    return Response.json({ data: answer(body.variables) });
  };
  const tenants: Record<string, unknown>[] = [];
  let n = 0;
  const options = (twins: TwinDrivers, onWorker?: () => void): LocalTargetOptions => ({
    apiUrl: 'http://api/graphql',
    fetch: fetchFn,
    createTenant: async (_name, settings) => {
      tenants.push(settings);
      events.push('tenant');
      return { tenantId: `tenant-${++n}`, key: 'spur_key' };
    },
    startWorker: async (tenantId) => {
      events.push(`worker ${tenantId}`);
      onWorker?.();
      return {
        stop: async () => void events.push(`stop ${tenantId}`),
        artifacts: async (): Promise<Artifact[]> => [],
      };
    },
    twins,
  });
  return { calls, events, tenants, options };
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe('bindings on the local target', () => {
  it('WP-314g AC3 tenant settings are written when the tenant is created, before the bundle', async () => {
    const remote = new MemoryRemote();
    const api = fakeApi([
      { id: 'c1', code: 'in', direction: 'IN', type: 'sftp', settings: sftpSettings(remote) },
    ]);
    const target = createLocalTarget(
      api.options({ ...defaultTwinDrivers, sftp: () => createSftpDriver(memorySftp(remote)) }),
    );
    const session = await target.open({
      name: 'acks',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: remote.password } },
      channels: ['in'],
      tenantSettings: { defaultAckSlaMinutes: 60 },
    });
    expect(api.tenants).toEqual([{ defaultAckSlaMinutes: 60 }]);
    expect(api.events.slice(0, 2)).toEqual(['tenant', 'HoldoutUpload']);
    await session.close();
  });

  it('WP-314g AC1 bound settings, tokens replaced, are saved with upsertChannel after the bundle and before the secrets', async () => {
    const remote = new MemoryRemote();
    const api = fakeApi([
      { id: 'c1', code: 'in', direction: 'IN', type: 'sftp', settings: sftpSettings(remote) },
    ]);
    const target = createLocalTarget(
      api.options({ ...defaultTwinDrivers, sftp: () => createSftpDriver(memorySftp(remote)) }),
    );
    const session = await target.open({
      name: 'Orders A',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: remote.password } },
      channels: ['in'],
      bindings: {
        in: {
          settings: {
            inboundPath: '/upload/{scenario}/in',
            host: '{twin.host}',
            port: '{twin.port}',
          },
        },
      },
    });
    expect(api.events).toEqual([
      'tenant',
      'HoldoutUpload',
      'HoldoutPreview',
      'HoldoutApply',
      'HoldoutChannels',
      'HoldoutBind',
      'HoldoutSecret',
      'worker tenant-1',
    ]);
    const input = api.calls.find((c) => c.op === 'HoldoutBind')?.variables.input as {
      settings: Record<string, unknown>;
    };
    expect(input).toMatchObject({ id: 'c1', code: 'in', name: 'in name', direction: 'IN' });
    // Merged over the bundle's settings; `{twin.*}` from the sftp driver, the port a number.
    expect(input.settings).toEqual({
      ...sftpSettings(remote),
      inboundPath: expect.stringMatching(/^\/upload\/orders-a-[0-9a-f]{8}\/in$/),
      host: SFTP_HOST,
      port: 2222,
    });
    // The twin works on the bound location.
    await session.drop('in', 'orders.edi', Buffer.from('UNA'));
    expect(remote.files.has(abs(`${input.settings.inboundPath}/orders.edi`))).toBe(true);
    await session.close();
  });

  it('WP-314g AC4 a binding the type schema refuses fails the setup naming the channel and field paths only', async () => {
    const remote = new MemoryRemote();
    const api = fakeApi(
      [{ id: 'c1', code: 'in', direction: 'IN', type: 'sftp', settings: sftpSettings(remote) }],
      {
        HoldoutBind: () => ({
          upsertChannel: {
            channel: null,
            errors: [
              { code: 'CONFIG_INVALID', field: ['input', 'settings', 'port'] },
              { code: 'CONFIG_INVALID', field: ['input', 'settings', 'inboundPath'] },
            ],
          },
        }),
      },
    );
    const target = createLocalTarget(
      api.options({ ...defaultTwinDrivers, sftp: () => createSftpDriver(memorySftp(remote)) }),
    );
    const error = await target
      .open({
        name: 'bad',
        bundle: Buffer.from('zip'),
        secrets: { in: { password: remote.password } },
        channels: ['in'],
        bindings: { in: { settings: { port: 'not-a-port-99', inboundPath: '' } } },
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(SetupError);
    expect((error as Error).message).toBe(
      'channel in: the binding was refused at settings.port, settings.inboundPath',
    );
    expect(api.events).not.toContain('HoldoutSecret');
    expect(api.events.some((e) => e.startsWith('worker'))).toBe(false);
  });

  it('WP-314g a token without a value for the channel fails the setup naming the token only', async () => {
    const api = fakeApi([
      { id: 'c1', code: 'in', direction: 'IN', type: 'localdir', settings: { folder: '/tmp/x' } },
    ]);
    const target = createLocalTarget(api.options(defaultTwinDrivers));
    await expect(
      target.open({
        name: 'x',
        bundle: Buffer.from('zip'),
        secrets: {},
        channels: ['in'],
        bindings: { in: { settings: { folder: '/tmp/{twin.host}' } } },
      }),
    ).rejects.toThrow('channel in: {twin.host} has no value for this channel');
  });

  it('WP-314g AC1 AC7 two scenarios of one bundle with folders bound to {scenario} run at once; unbound ones wait', async () => {
    const root = await tempRoot();
    const api = fakeApi([
      {
        id: 'c1',
        code: 'in',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: join(root, 'in') },
      },
      {
        id: 'c2',
        code: 'out',
        direction: 'OUT',
        type: 'localdir',
        settings: { folder: join(root, 'out') },
      },
    ]);
    const target = createLocalTarget(api.options(defaultTwinDrivers));
    const bound = (name: string) => ({
      name,
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['in', 'out'],
      bindings: {
        in: { settings: { folder: join(root, '{scenario}', 'in') } },
        out: { settings: { folder: join(root, '{scenario}', 'out') } },
      },
    });
    // Both sessions are open at the same time: neither waits for the other's claim.
    const [one, two] = await Promise.all([target.open(bound('one')), target.open(bound('two'))]);
    await one.drop('in', 'a.edi', Buffer.from('A'));
    await two.drop('in', 'b.edi', Buffer.from('B'));
    const folders = (await readdir(root)).filter((f) => f !== 'in' && f !== 'out').sort();
    expect(folders).toEqual([expect.stringMatching(/^one-/), expect.stringMatching(/^two-/)]);
    for (const [i, folder] of folders.entries()) {
      expect(await readdir(join(root, folder, 'in'))).toEqual([i === 0 ? 'a.edi' : 'b.edi']);
    }
    // Without bindings the second scenario waits for the first (Q-287 point 2).
    await Promise.all([one.close(), two.close()]);
    const plain = { name: 'p', bundle: Buffer.from('zip'), secrets: {}, channels: ['in', 'out'] };
    const first = await target.open(plain);
    let secondOpened = false;
    const second = target.open(plain).then((s) => {
      secondOpened = true;
      return s;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(secondOpened).toBe(false);
    await first.close();
    await (await second).close();
  });
});

describe('prepared folders and files (CR-037 section 5)', () => {
  const prepareOf = (
    folders: string[],
    files: { name: string; folder?: string; bytes: Uint8Array }[],
  ): ChannelBinding => ({ prepare: { folders, files } });

  it('WP-314g AC2 localdir: folders and files exist before the first step and are gone after the scenario', async () => {
    const root = await tempRoot();
    const inFolder = join(root, 'in');
    const api = fakeApi([
      { id: 'c1', code: 'in', direction: 'IN', type: 'localdir', settings: { folder: inFolder } },
    ]);
    let atWorker: string[] | undefined;
    const target = createLocalTarget(
      api.options(defaultTwinDrivers, () => {
        void readdir(inFolder).then((names) => {
          atWorker = names;
        });
      }),
    );
    const done = join(root, '{scenario}', 'done');
    const session = await target.open({
      name: 'prep',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['in'],
      bindings: {
        in: prepareOf(
          [join(root, '{scenario}'), done],
          [
            { name: 'left.edi', bytes: Buffer.from('LEFT') },
            { name: 'old.edi', folder: done, bytes: Buffer.from('OLD') },
          ],
        ),
      },
    });
    const [scenarioFolder] = (await readdir(root)).filter((f) => f.startsWith('prep-'));
    expect(scenarioFolder).toBeDefined();
    const prepared = join(root, scenarioFolder as string);
    expect(await readdir(join(prepared, 'done'))).toEqual(['old.edi']);
    expect(await readdir(inFolder)).toEqual(['left.edi']);
    // The files were there when the worker started.
    expect(api.events.at(-1)).toBe('worker tenant-1');
    expect(atWorker).toEqual(['left.edi']);
    await session.close();
    expect(await exists(prepared)).toBe(false);
    expect(await readdir(inFolder)).toEqual([]);
  });

  it('WP-314g AC2 localdir: prepared folders and placed files are removed when the setup fails', async () => {
    const root = await tempRoot();
    const inFolder = join(root, 'in');
    const api = fakeApi([
      { id: 'c1', code: 'in', direction: 'IN', type: 'localdir', settings: { folder: inFolder } },
    ]);
    const options = api.options(defaultTwinDrivers);
    options.startWorker = async () => {
      throw new Error('no worker');
    };
    const target = createLocalTarget(options);
    await expect(
      target.open({
        name: 'prep',
        bundle: Buffer.from('zip'),
        secrets: {},
        channels: ['in'],
        bindings: {
          in: prepareOf(
            [join(root, 'p-{scenario}')],
            [{ name: 'left.edi', bytes: Buffer.from('L') }],
          ),
        },
      }),
    ).rejects.toThrow('starting the worker for the scenario tenant failed');
    expect((await readdir(root)).filter((f) => f.startsWith('p-'))).toEqual([]);
    expect(await readdir(inFolder)).toEqual([]);
  });

  it.each(['sftp', 'ftp'] as const)(
    'WP-314g AC2 %s: folders and files exist on the twin before the first step and are gone after the scenario',
    async (type) => {
      const remote = new MemoryRemote();
      const settings =
        type === 'sftp'
          ? sftpSettings(remote)
          : { host: 'ftp.twin.example', port: 2121, username: 'spur', inboundPath: '/upload/in' };
      const api = fakeApi([{ id: 'c1', code: 'in', direction: 'IN', type, settings }]);
      let seen: { dirs: string[]; files: string[] } | undefined;
      const twins: TwinDrivers = {
        ...defaultTwinDrivers,
        sftp: () => createSftpDriver(memorySftp(remote)),
        ftp: () => createFtpDriver(memoryFtp(remote).factory),
      };
      const target = createLocalTarget(
        api.options(twins, () => {
          seen = { dirs: [...remote.dirs], files: [...remote.files.keys()] };
        }),
      );
      const session = await target.open({
        name: 'prep',
        bundle: Buffer.from('zip'),
        secrets: { in: { password: remote.password } },
        channels: ['in'],
        bindings: {
          in: {
            settings: { inboundPath: '/upload/{scenario}/in' },
            ...prepareOf(
              ['/upload/{scenario}', '/upload/{scenario}/done'],
              [
                { name: 'left.edi', bytes: Buffer.from('LEFT') },
                { name: 'old.edi', folder: '/upload/{scenario}/done', bytes: Buffer.from('OLD') },
              ],
            ),
          },
        },
      });
      const token = [...remote.dirs].find((d) => /^\/upload\/prep-[0-9a-f]{8}$/.test(d)) as string;
      expect(token).toBeDefined();
      expect(seen?.dirs).toEqual(expect.arrayContaining([token, `${token}/done`, `${token}/in`]));
      expect(seen?.files).toEqual(
        expect.arrayContaining([`${token}/in/left.edi`, `${token}/done/old.edi`]),
      );
      await session.close();
      expect([...remote.dirs].filter((d) => d.startsWith(token))).toEqual([]);
      expect([...remote.files.keys()].filter((f) => f.startsWith(token))).toEqual([]);
    },
  );

  it('WP-314g AC2 s3: prepared prefixes hold the placed objects before the first step and none after the scenario', async () => {
    const server = new MemoryS3Server({
      clock: new TestClock(new Date('2026-12-24T00:00:00Z')),
      accessKeyId: 'stack-key',
      secretAccessKey: 'stack-secret',
    });
    server.createBucket(BUCKET);
    const stack = { credentials: { accessKeyId: 'stack-key', secretAccessKey: 'stack-secret' } };
    const s3 = () => createS3Driver({ clientFactory: server.factory, stack });
    const channel: TwinChannel = {
      id: 'c1',
      code: 'in',
      direction: 'in',
      type: 's3',
      settings: { bucket: BUCKET, endpoint: S3_ENDPOINT, prefix: 'in/' },
    };
    const api = fakeApi([{ ...channel, direction: 'IN' }]);
    const probe = s3();
    const listAt = async (prefix: string) =>
      (await probe.list(probe.folders?.at(channel, prefix) as TwinChannel, {})).map((f) => f.name);
    const target = createLocalTarget(api.options({ ...defaultTwinDrivers, s3 }));
    const session = await target.open({
      name: 'prep',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['in'],
      bindings: {
        in: {
          settings: { prefix: 'in/{scenario}/' },
          ...prepareOf(
            ['done/{scenario}/'],
            [
              { name: 'left.edi', bytes: Buffer.from('LEFT') },
              { name: 'old.edi', folder: 'done/{scenario}/', bytes: Buffer.from('OLD') },
            ],
          ),
        },
      },
    });
    const bind = api.calls.find((c) => c.op === 'HoldoutBind')?.variables.input as {
      settings: { prefix: string };
    };
    const token = bind.settings.prefix.split('/')[1] as string;
    expect({ in: await listAt(`in/${token}/`), done: await listAt(`done/${token}/`) }).toEqual({
      in: ['left.edi'],
      done: ['old.edi'],
    });
    await session.close();
    expect(await listAt(`in/${token}/`)).toEqual([]);
    expect(await listAt(`done/${token}/`)).toEqual([]);
    // `{twin.host}` and `{twin.port}` of an s3 channel come from its endpoint, and (WP-608g)
    // `{twin.bucket}` from its bucket.
    expect(probe.tokens?.(channel)).toEqual({
      host: 's3.twin.example',
      port: 7070,
      bucket: 'partner-bucket',
    });
  });

  it('WP-314g prepared folders on a twin without folders fail the setup naming the channel and type', async () => {
    const api = fakeApi([
      { id: 'c1', code: 'out', direction: 'OUT', type: 'http-out', settings: { url: 'http://x' } },
    ]);
    const twins: TwinDrivers = {
      'http-out': () => ({
        needsSecret: false,
        claimKey: () => 'http-out:x',
        prepare: async () => {},
        drop: async () => {},
        list: async () => [],
        clean: async () => {},
        close: async () => {},
      }),
    };
    const target = createLocalTarget(api.options(twins));
    await expect(
      target.open({
        name: 'x',
        bundle: Buffer.from('zip'),
        secrets: {},
        channels: ['out'],
        bindings: { out: prepareOf(['/a/{scenario}'], []) },
      }),
    ).rejects.toThrow('channel out: the http-out twin has no folders');
  });
});

// Review of #286: a prepared folder is the scenario's own, made by the runner, and only what the
// runner made is removed.
describe('prepared folders are the scenario own (review of #286)', () => {
  const prepareOf = (
    folders: string[],
    files: { name: string; folder?: string; bytes: Uint8Array }[] = [],
  ): ChannelBinding => ({ prepare: { folders, files } });

  it('WP-314g a prepared folder without a {scenario} segment, with a . or .. segment or a backslash is an invalid scenario', async () => {
    const rule =
      'a prepared folder needs a {scenario} segment and no ., .. or empty segment or backslash';
    for (const [folder, at] of [
      ['/upload/shared', 0],
      ['/upload/{scenario}/../in', 0],
      ['/upload/./{scenario}', 0],
      ['..\\{scenario}', 0],
      ['/upload//{scenario}', 0],
      ['/etc', 0],
    ] as const) {
      expect(await loadError({ channels: { in: { prepare: { folders: [folder] } } } })).toBe(
        `Scenario bound: invalid manifest (channels.in.prepare.folders.${at}: ${rule})`,
      );
    }
    // The reviewer's probe: a shared parent of a channel location.
    expect(
      await loadError({
        channels: {
          in: {
            settings: { inboundPath: '/upload/shared/in' },
            prepare: { folders: ['/upload/shared'] },
          },
        },
      }),
    ).toContain(`channels.in.prepare.folders.0: ${rule}`);
    await expect(
      load({
        channels: { in: { prepare: { folders: ['/upload/{scenario}', 'done/{scenario}/'] } } },
      }),
    ).resolves.toMatchObject({ name: 'bound' });
  });

  /**
   * The driver of `type` from `twins`, whose `folders.exists` first lets `appear` put a folder in
   * place: the scenario's folder names hold its random `{scenario}` value, so a folder that is
   * "already there" can only be made once that value is known.
   */
  const withAppearing = (
    twins: TwinDrivers,
    type: string,
    appear: (folder: string) => Promise<void> | void,
  ): TwinDrivers => ({
    ...twins,
    [type]: (context) => {
      const driver = (twins[type] as NonNullable<TwinDrivers[string]>)(context);
      const folders = driver.folders as NonNullable<typeof driver.folders>;
      return {
        ...driver,
        folders: {
          ...folders,
          exists: async (channel, secrets, folder) => {
            await appear(folder);
            return folders.exists(channel, secrets, folder);
          },
        },
      };
    },
  });

  it('WP-314g localdir: a prepared folder that already exists fails the setup and is left as it was', async () => {
    const root = await tempRoot();
    const api = fakeApi([
      {
        id: 'c1',
        code: 'in',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: join(root, 'in') },
      },
    ]);
    // A folder that is there before the runner makes it, with a file in it (anyone's).
    let existing = '';
    const twins = withAppearing(defaultTwinDrivers, 'localdir', async (folder) => {
      if (!folder.includes('kept-')) return;
      existing = folder;
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'theirs.edi'), 'THEIRS');
    });
    const target = createLocalTarget(api.options(twins));
    const error = await target
      .open({
        name: 'prep',
        bundle: Buffer.from('zip'),
        secrets: {},
        channels: ['in'],
        bindings: {
          in: prepareOf([join(root, 'own-{scenario}'), join(root, 'kept-{scenario}')]),
        },
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect((error as Error).message).toBe('channel in: a prepared folder already exists');
    expect(await readdir(existing)).toEqual(['theirs.edi']);
    // The folder the runner made before the refusal is gone again.
    expect((await readdir(root)).filter((f) => f.startsWith('own-'))).toEqual([]);
    expect(api.events.some((e) => e.startsWith('worker'))).toBe(false);
  });

  it('WP-717 AC1 two channels on one twin preparing an overlapping {scenario} folder are refused before anything is made, naming both and the folder', async () => {
    const root = await tempRoot();
    const api = fakeApi([
      {
        id: 'c1',
        code: 'a',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: join(root, 'a') },
      },
      {
        id: 'c2',
        code: 'b',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: join(root, 'b') },
      },
    ]);
    const target = createLocalTarget(api.options(defaultTwinDrivers));
    const shared = join(root, 'shared-{scenario}');
    const error = await target
      .open({
        name: 'overlap',
        bundle: Buffer.from('zip'),
        secrets: {},
        channels: ['a', 'b'],
        bindings: {
          a: prepareOf([join(shared, 'x')]),
          b: prepareOf([join(root, 'own-{scenario}'), join(shared, 'y')]),
        },
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(SetupError);
    expect((error as Error).message).toBe(`channels a and b both prepare the folder ${shared}`);
    // Refused before any folder was made, and before the worker.
    expect((await readdir(root)).filter((f) => /^(shared|own)-/.test(f))).toEqual([]);
    expect(api.events.some((e) => e.startsWith('worker'))).toBe(false);

    // The same folder on one channel, or folders that do not overlap, are fine.
    const session = await target.open({
      name: 'apart',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['a', 'b'],
      bindings: {
        a: prepareOf([join(shared, 'x'), join(shared, 'z')]),
        b: prepareOf([join(root, 'own-{scenario}', 'y')]),
      },
    });
    await session.close();
  });

  it('WP-314g sftp: a prepared folder that already exists fails the setup and is left as it was, even when empty', async () => {
    const remote = new MemoryRemote();
    const api = fakeApi([
      { id: 'c1', code: 'in', direction: 'IN', type: 'sftp', settings: sftpSettings(remote) },
    ]);
    const existing: string[] = [];
    const twins = withAppearing(
      { ...defaultTwinDrivers, sftp: () => createSftpDriver(memorySftp(remote)) },
      'sftp',
      (folder) => {
        if (folder.includes('kept-')) remote.write(`${folder}/theirs.edi`, 'THEIRS');
        else if (folder.includes('empty-')) remote.mkdirs(folder);
        else return;
        existing.push(folder);
      },
    );
    const target = createLocalTarget(api.options(twins));
    for (const other of ['/upload/kept-{scenario}', '/upload/empty-{scenario}']) {
      await expect(
        target.open({
          name: 'prep',
          bundle: Buffer.from('zip'),
          secrets: { in: { password: remote.password } },
          channels: ['in'],
          bindings: { in: prepareOf(['/upload/own-{scenario}', other]) },
        }),
      ).rejects.toThrow('channel in: a prepared folder already exists');
    }
    const [kept, empty] = existing as [string, string];
    expect(remote.files.get(`${kept}/theirs.edi`)?.toString()).toBe('THEIRS');
    expect(remote.dirs.has(empty)).toBe(true);
    expect([...remote.dirs].filter((d) => d.startsWith('/upload/own-'))).toEqual([]);
    expect(remote.ops.some((op) => op.startsWith(`rmdir ${kept}`))).toBe(false);
    expect(remote.ops.some((op) => op.startsWith(`rmdir ${empty}`))).toBe(false);
  });

  it('WP-314g a prepared parent of the channel location is removed with what the scenario put in it, and nothing beside it', async () => {
    const root = await tempRoot();
    const api = fakeApi([
      {
        id: 'c1',
        code: 'in',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: join(root, 'in') },
      },
    ]);
    await mkdir(join(root, 'sibling'));
    await writeFile(join(root, 'sibling', 'theirs.edi'), 'THEIRS');
    const target = createLocalTarget(api.options(defaultTwinDrivers));
    const own = join(root, '{scenario}');
    const session = await target.open({
      name: 'prep',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['in'],
      bindings: { in: { settings: { folder: join(own, 'in') }, ...prepareOf([own]) } },
    });
    await session.drop('in', 'a.edi', Buffer.from('A'));
    await session.close();
    expect((await readdir(root)).sort()).toEqual(['sibling']);
    expect(await readdir(join(root, 'sibling'))).toEqual(['theirs.edi']);
  });

  it('WP-314g claim keys of a parent and a child location overlap', async () => {
    const claims = locationClaims();
    for (const [first, second] of [
      ['/data/a', '/data/a/b'],
      ['sftp://h:22/upload/a/b', 'sftp://h:22/upload/a'],
      ['s3://bucket/in/', 's3://bucket/in/x/'],
    ] as const) {
      const release = await claims.claim([first]);
      let got = false;
      const waiting = claims.claim([second]).then((r) => {
        got = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(got).toBe(false);
      release();
      (await waiting)();
    }
    // Siblings and names that only share a prefix do not overlap.
    const a = await claims.claim(['/data/a']);
    const b = await claims.claim(['/data/ab', '/data/b']);
    a();
    b();
  });
});

// Review of #288: a prepared folder keeps the Q-521 rule after its tokens are replaced.
describe('prepared folders after token replacement (review of #288)', () => {
  it('WP-314g a {twin.*} token in prepare is an invalid scenario', async () => {
    expect(
      await loadError({
        channels: { in: { prepare: { folders: ['/upload/{scenario}/{twin.host}'] } } },
      }),
    ).toBe(
      'Scenario bound: invalid manifest (channels.in.prepare.folders.0: only {scenario} may be used in prepare)',
    );
  });

  it('WP-314g sftp: a bundle host with .. cannot turn a prepared folder into an existing tree, which is kept', async () => {
    const remote = new MemoryRemote();
    remote.write('/upload/theirs/keep.edi', 'KEEP');
    const api = fakeApi([
      {
        id: 'c1',
        code: 'in',
        direction: 'IN',
        type: 'sftp',
        settings: { ...sftpSettings(remote), host: '../../upload/theirs' },
      },
    ]);
    const target = createLocalTarget(
      api.options({ ...defaultTwinDrivers, sftp: () => createSftpDriver(memorySftp(remote)) }),
    );
    // The target takes the manifest as loaded; this one never passes load, so the target checks too.
    await expect(
      target.open({
        name: 'prep',
        bundle: Buffer.from('zip'),
        secrets: { in: { password: remote.password } },
        channels: ['in'],
        bindings: {
          in: {
            settings: { host: SFTP_HOST },
            prepare: {
              folders: ['/upload/{scenario}/{twin.host}/x', '/upload/{scenario}/{twin.host}'],
              files: [],
            },
          },
        },
      }),
    ).rejects.toThrow('channel in: a prepared folder breaks the folder rule after its tokens');
    expect(remote.files.get('/upload/theirs/keep.edi')?.toString()).toBe('KEEP');
    expect(remote.ops.some((op) => op.startsWith('rmdir'))).toBe(false);
  });

  it('WP-314g every prepared folder is checked; the {scenario} folder the runner made is removed too', async () => {
    const root = await tempRoot();
    const api = fakeApi([
      {
        id: 'c1',
        code: 'in',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: join(root, 'in') },
      },
    ]);
    const target = createLocalTarget(api.options(defaultTwinDrivers));
    const session = await target.open({
      name: 'prep',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['in'],
      bindings: {
        in: { prepare: { folders: [join(root, '{scenario}', 'deep', 'er')], files: [] } },
      },
    });
    expect((await readdir(root)).filter((f) => f.startsWith('prep-'))).toHaveLength(1);
    await session.close();
    expect((await readdir(root)).filter((f) => f.startsWith('prep-'))).toEqual([]);
  });
});

describe('localdir prepared folders do not follow links (review of #288)', () => {
  it('WP-314g a link at a prepared path is there, even when it points nowhere', async () => {
    const root = await tempRoot();
    await symlink(join(root, 'nowhere'), join(root, 'link'));
    const driver = defaultTwinDrivers.localdir?.();
    const channel: TwinChannel = {
      id: 'c1',
      code: 'in',
      direction: 'in',
      type: 'localdir',
      settings: { folder: join(root, 'in') },
    };
    expect(await driver?.folders?.exists(channel, {}, join(root, 'link'))).toBe(true);
    expect(await driver?.folders?.exists(channel, {}, join(root, 'absent'))).toBe(false);
  });
});
