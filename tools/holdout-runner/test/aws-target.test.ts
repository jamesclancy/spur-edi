import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TestClock } from '@spur/adapters-local';
import { MemoryS3Server } from '@spur/channels/testing';
import { buildBundleArchive } from '@spur/domain';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type AwsTargetConfig, parseTargetConfig } from '../src/aws/config.ts';
import { awsTwinDrivers, createAwsTarget } from '../src/aws/target.ts';
import { main } from '../src/cli.ts';
import { CHANNEL_IDS, persistedManifest } from '../src/documents.ts';
import { FEATURES } from '../src/features.ts';
import type { TwinDriver } from '../src/local/twins/driver.ts';
import { SetupError } from '../src/target.ts';
import { AS2, fakeTransfer } from './as2-stubs.ts';
import { OUTPUT, SECRET_PAYLOAD, tempRoot, v2, writeScenario } from './helpers.ts';

// WP-608d: the `aws` target against a fake remote API (unit tests with a fake fetch): tenants
// from create-tenant through the operator invoke, persisted documents, and artifact reads through
// `artifacts`, `artifact` and `trace` only.

const API = 'https://api.staging.example.test/graphql';
const CONFIG: AwsTargetConfig = parseTargetConfig(
  JSON.stringify({
    apiUrl: API,
    migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
    runnerEmail: 'holdout-runner@example.test',
    twins: {},
  }),
);
const MANIFEST = persistedManifest();

interface Stored {
  id: string;
  kind: string;
  direction: string;
  stage: string;
  status: string;
  ackState: string;
  filename?: string;
  channel?: { id: string } | null;
  error?: { code: string; tenantCode: string | null } | null;
  events?: { level: string; code: string | null; data: unknown; message?: string }[];
  children?: string[];
}

/** The remote: tenants made by create-tenant, their artifacts in the tracking store and index. */
function fakeRemote(channelType = 'mem') {
  const tenants = new Map<string, { key: string; slug: string }>();
  /** WP-608f: channels still active, and API keys by tenant (revoked ones leave `tenants`). */
  const active = new Map<string, Set<string>>();
  const revoked = new Set<string>();
  const invokes: { functionName: string; payload: Record<string, unknown> }[] = [];
  const calls: { op: string; tenant?: string; body: Record<string, unknown> }[] = [];
  const tracking = new Map<string, Map<string, Stored>>();
  const index = new Map<string, string[]>();
  const outbound = new Map<string, { name: string; bytes: Uint8Array }[]>();
  const roleKeys: string[] = [];
  const failing = { trace: false, cleanup: false };
  let answer: ((payload: Record<string, unknown>) => Record<string, unknown>) | undefined;

  const invoke = async (call: { functionName: string; payload: string }) => {
    const payload = JSON.parse(call.payload) as Record<string, unknown>;
    invokes.push({ functionName: call.functionName, payload });
    if (answer !== undefined) return { payload: JSON.stringify(answer(payload)) };
    const tenantId = randomUUID();
    const key = `spur_${randomUUID().replaceAll('-', '')}`;
    tenants.set(tenantId, { key, slug: String(payload.slug) });
    tracking.set(tenantId, new Map());
    index.set(tenantId, []);
    active.set(tenantId, new Set(['c-in', 'c-out']));
    return {
      payload: JSON.stringify({
        command: 'create-tenant',
        tenantId,
        slug: payload.slug,
        created: true,
        adminAssigned: true,
        apiKey: key,
      }),
    };
  };

  const tenantOf = (auth: string | null) => {
    if (revoked.has(String(auth).slice(7))) return undefined;
    for (const [id, t] of tenants) if (auth === `Bearer ${t.key}`) return id;
    for (const k of roleKeys) if (auth === `Bearer ${k.split(' ')[1]}`) return k.split(' ')[0];
    return undefined;
  };
  /** The tenant's keys as `apiKeys` lists them: the admin key, then its role keys. */
  const keysOf = (tenant: string) => [
    { id: `admin-${tenant}`, name: 'Holdout runner', secret: tenants.get(tenant)?.key ?? '' },
    ...roleKeys
      .filter((k) => k.startsWith(`${tenant} `))
      .map((k, i) => ({
        id: `role-${i}-${tenant}`,
        name: 'Holdout runner (role)',
        secret: k.split(' ')[1] ?? '',
      })),
  ];
  const CLEANUP_OPS = [
    'HoldoutCleanupChannels',
    'HoldoutBind',
    'HoldoutApiKeys',
    'HoldoutRevokeKey',
  ];

  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'https://blobs.example.test/put') return new Response(null, { status: 200 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const text = typeof body.documentId === 'string' ? MANIFEST[body.documentId] : undefined;
    const op = /(?:query|mutation)\s+(\w+)/.exec(text ?? String(body.query))?.[1] ?? '';
    const tenant = tenantOf(new Headers(init?.headers).get('authorization'));
    calls.push({ op, ...(tenant === undefined ? {} : { tenant }), body });
    if (tenant === undefined) return Response.json({ errors: [{ extensions: { code: 'AUTH' } }] });
    const v = (body.variables ?? {}) as Record<string, unknown>;
    const store = tracking.get(tenant) as Map<string, Stored>;
    const data: Record<string, () => unknown> = {
      HoldoutUpload: () => ({
        createUpload: { uploadKey: 'k', url: 'https://blobs.example.test/put', headers: {} },
      }),
      HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
      HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
      HoldoutChannels: () => ({
        channels: [
          { id: 'c-in', code: 'in', name: 'in', direction: 'IN', type: channelType, settings: {} },
          { id: 'c-out', code: 'out', name: 'out', direction: 'OUT', type: 'mem', settings: {} },
        ],
      }),
      HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
      HoldoutCleanupChannels: () => ({
        channels: ['c-in', 'c-out'].map((id) => ({
          id,
          code: id.slice(2),
          name: id.slice(2),
          direction: id === 'c-in' ? 'IN' : 'OUT',
          type: id === 'c-in' ? channelType : 'mem',
          settings: {},
          scheduleCron: null,
          timezone: null,
          filenameTemplate: null,
          archive: false,
          active: active.get(tenant)?.has(id) ?? false,
        })),
      }),
      HoldoutBind: () => {
        const input = v.input as { id: string; active?: boolean };
        if (input.active === false) active.get(tenant)?.delete(input.id);
        return { upsertChannel: { channel: { settings: {} }, errors: [] } };
      },
      HoldoutApiKeys: () => ({
        apiKeys: keysOf(tenant).map(({ id, name, secret }) => ({
          id,
          name,
          revokedAt: revoked.has(secret) ? '2026-12-27T00:00:00Z' : null,
        })),
      }),
      HoldoutRevokeKey: () => {
        const key = keysOf(tenant).find((k) => k.id === v.id);
        if (key !== undefined) revoked.add(key.secret);
        return { revokeApiKey: { deletedId: v.id, errors: [] } };
      },
      HoldoutArtifactIds: () => ({
        artifacts: {
          pageInfo: { hasNextPage: false, endCursor: null },
          edges: (index.get(tenant) ?? []).map((id) => ({ node: { id } })),
        },
      }),
      HoldoutArtifact: () => {
        const a = store.get(String(v.id));
        if (a === undefined) return { artifact: null };
        const { children: _, events, ...rest } = a;
        return { artifact: { ...rest, ...(v.events === true ? { events: events ?? [] } : {}) } };
      },
      HoldoutTrace: () => {
        const nodes: { id: string }[] = [];
        const walk = (id: string) => {
          nodes.push({ id });
          for (const c of store.get(id)?.children ?? []) walk(c);
        };
        walk(String(v.id));
        return { trace: { nodes } };
      },
      HoldoutRoleKey: () => {
        const secret = `spur_${randomUUID().replaceAll('-', '')}`;
        roleKeys.push(`${tenant} ${secret}`);
        return { createApiKey: { secret, errors: [] } };
      },
      HoldoutChannelIds: () => ({ channels: [{ id: 'c-in', code: 'in' }] }),
    };
    if (failing.cleanup && CLEANUP_OPS.includes(op)) {
      return Response.json({ errors: [{ extensions: { code: 'THROTTLED' } }] });
    }
    if (op === 'HoldoutTrace' && failing.trace) {
      return Response.json({ errors: [{ extensions: { code: 'THROTTLED' } }] });
    }
    const make = data[op];
    if (make === undefined) return Response.json({ errors: [{ extensions: { code: 'NOPE' } }] });
    return Response.json({ data: make() });
  };

  /** A twin for channel type `mem`: a drop on `in` is "processed" by the remote at once. */
  const memTwin = (context: { tenantId?: string | undefined } = {}): TwinDriver => ({
    needsSecret: false,
    claimKey: (channel) => `mem://${context.tenantId}/${channel.code}`,
    prepare: async () => {},
    async drop(channel, _secrets, name, bytes) {
      const tenant = context.tenantId as string;
      const fails = new TextDecoder().decode(bytes).includes('FAIL');
      const store = tracking.get(tenant) as Map<string, Stored>;
      store.set('f1', {
        id: 'f1',
        kind: 'FILE',
        direction: 'IN',
        stage: 'RECEIVED',
        status: fails ? 'ERROR' : 'OK',
        ackState: 'NONE',
        filename: name,
        channel: { id: 'c-in' },
        error: fails ? { code: 'PARSE_SYNTAX', tenantCode: null } : null,
      });
      index.get(tenant)?.push('f1');
      if (!fails && channel.code === 'in') {
        outbound.set(tenant, [{ name: 'order.json', bytes: new TextEncoder().encode(OUTPUT) }]);
      }
    },
    list: async (channel) =>
      channel.code === 'out' ? (outbound.get(context.tenantId ?? '') ?? []) : [],
    clean: async () => {},
    close: async () => {},
  });

  return {
    tenants,
    invokes,
    calls,
    tracking,
    index,
    fetchFn,
    invoke,
    memTwin,
    failing,
    active,
    revoked,
    roleKeys,
    answerWith: (f: typeof answer) => {
      answer = f;
    },
  };
}

function awsTarget(remote: ReturnType<typeof fakeRemote>) {
  return createAwsTarget({
    config: CONFIG,
    invoke: remote.invoke,
    fetch: remote.fetchFn,
    twins: { mem: remote.memTwin },
  });
}

/** Everything written to the console, stdout and stderr until the test ends. */
function capturePrinted(): string[] {
  const printed: string[] = [];
  const keep = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
  const write = (chunk: unknown) => {
    printed.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
    return true;
  };
  const spies = [
    ...(['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(keep),
    ),
    vi.spyOn(process.stdout, 'write').mockImplementation(write),
    vi.spyOn(process.stderr, 'write').mockImplementation(write),
  ];
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
  });
  return printed;
}

const setup = (name = 's') => ({ name, bundle: new Uint8Array([1]), secrets: {}, channels: [] });

describe('WP-608d aws target', () => {
  it('WP-608d AC2 REQ-SEC-001 Q-698 every scenario gets its own tenant and key through create-tenant; the key never reaches the output or the report', async () => {
    const printed = capturePrinted();
    const remote = fakeRemote();
    const root = await tempRoot();
    await writeScenario(root, 'orders-pass');
    await writeScenario(root, 'orders-fail', {}, { 'inbound/orders.edi': 'FAIL' });
    const configFile = join(await tempRoot(), 'staging.json');
    await writeFile(configFile, JSON.stringify(CONFIG));
    const reportFile = join(await tempRoot(), 'report.json');
    const out: string[] = [];
    const code = await main(
      ['run', '--scenarios', root, '--target', 'aws', '--target-config', configFile],
      {
        env: {},
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        target: async (name, _env, config) => {
          expect(name).toBe('aws');
          expect(config).toEqual(CONFIG);
          return awsTarget(remote);
        },
        run: { pollMs: 10 },
      },
    );
    expect(code).toBe(1);
    // One create-tenant per scenario, with the runner's email and a key name, each a new slug.
    expect(remote.invokes).toHaveLength(2);
    for (const { functionName, payload } of remote.invokes) {
      expect(functionName).toBe('spur-staging-migrate');
      expect(payload).toMatchObject({
        command: 'create-tenant',
        adminEmail: 'holdout-runner@example.test',
        apiKeyName: expect.any(String),
      });
      expect(payload.slug).toMatch(/^holdout-[a-z0-9]+$/);
    }
    expect(new Set(remote.invokes.map((i) => i.payload.slug)).size).toBe(2);
    // No two scenarios share a tenant: each tenant's calls carry its own key only.
    const used = new Set(remote.calls.map((c) => c.tenant));
    expect(used.size).toBe(2);
    expect(remote.calls.every((c) => c.tenant !== undefined)).toBe(true);
    // The report has the target and the failure by scenario and symptom.
    const text = out.join('');
    expect(text).toContain('Holdout report (target aws)');
    expect(text).toContain('orders-fail: artifact');
    const keys = [...remote.tenants.values()].map((t) => t.key);
    await main(
      [
        'run',
        '--scenarios',
        root,
        '--target',
        'aws',
        '--target-config',
        configFile,
        '--report',
        reportFile,
      ],
      {
        env: {},
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        target: async () => awsTarget(remote),
        run: { pollMs: 10 },
      },
    );
    const report = await readFile(reportFile, 'utf8');
    expect(JSON.parse(report)).toMatchObject({ target: 'aws' });
    keys.push(...[...remote.tenants.values()].map((t) => t.key));
    expect(keys).toHaveLength(6);
    for (const key of keys) {
      expect(out.join('')).not.toContain(key);
      expect(report).not.toContain(key);
    }
    expect(`${out.join('')}${report}`).not.toContain('spur_');
    // Nor anything the process wrote: console, stdout and stderr, for the whole run.
    expect(printed.join('')).not.toContain('spur_');
  });

  it('WP-608d AC3 a failed trace (auth, throttling) fails the read instead of looking like an artifact without children', async () => {
    const remote = fakeRemote();
    const session = await awsTarget(remote).open(setup());
    const store = remote.tracking.get(session.tenantId) as Map<string, Stored>;
    remote.index.set(session.tenantId, ['f1']);
    store.set('f1', {
      id: 'f1',
      kind: 'FILE',
      direction: 'IN',
      stage: 'RECEIVED',
      status: 'OK',
      ackState: 'NONE',
      children: ['d1'],
    });
    remote.failing.trace = true;
    await expect(session.artifacts()).rejects.toThrow('HoldoutTrace failed (THROTTLED)');
    await session.close();
  });

  it('WP-608d AC2 Q-833 a create-tenant answer without an admin key fails the setup, with one invoke and no retry', async () => {
    const answers: [string, (p: Record<string, unknown>) => Record<string, unknown>][] = [
      [
        'no admin key',
        (p) => ({
          command: 'create-tenant',
          tenantId: randomUUID(),
          slug: p.slug,
          created: true,
          adminAssigned: false,
        }),
      ],
      [
        'not a new tenant',
        (p) => ({
          command: 'create-tenant',
          tenantId: randomUUID(),
          slug: p.slug,
          created: false,
          adminAssigned: false,
        }),
      ],
      ['unexpected answer', () => ({ hello: 'world' })],
    ];
    for (const [symptom, answer] of answers) {
      const remote = fakeRemote();
      remote.answerWith(answer);
      const error = await awsTarget(remote)
        .open(setup())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SetupError);
      expect((error as Error).message).toContain('creating the scenario tenant failed');
      expect((error as Error).message).toContain(symptom);
      expect(remote.invokes).toHaveLength(1);
      expect(remote.calls).toEqual([]);
    }
    // A refused or failed invoke is not retried either.
    for (const invoke of [
      async () => ({ payload: '{"errorMessage":"boom"}', functionError: 'Unhandled' }),
      async () => {
        throw new Error('network down');
      },
    ]) {
      let count = 0;
      const target = createAwsTarget({
        config: CONFIG,
        invoke: async () => {
          count++;
          return invoke();
        },
        fetch: fakeRemote().fetchFn,
      });
      const error = await target.open(setup()).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/^creating the scenario tenant failed: /);
      expect((error as Error).message).not.toContain('boom');
      expect(count).toBe(1);
    }
  });

  it('WP-608d AC3 REQ-API-011 Q-287 point 6 artifacts are read only through artifacts, artifact and trace; the current state and an artifact the index lacks are seen', async () => {
    const remote = fakeRemote();
    const session = await awsTarget(remote).open(setup());
    const store = remote.tracking.get(session.tenantId) as Map<string, Stored>;
    // The index knows the file only, and an id the tracking store no longer has.
    remote.index.set(session.tenantId, ['f1', 'gone']);
    store.set('f1', {
      id: 'f1',
      kind: 'FILE',
      direction: 'IN',
      stage: 'PARSED',
      status: 'OK',
      ackState: 'NONE',
      filename: 'orders.edi',
      channel: { id: 'c-in' },
      children: ['d1'],
    });
    store.set('d1', {
      id: 'd1',
      kind: 'DOCUMENT',
      direction: 'IN',
      stage: 'TRANSLATED',
      status: 'ERROR',
      ackState: 'EXPECTED',
      error: { code: 'MAPPING_FAILED', tenantCode: 'NO_PRICE' },
      events: [{ level: 'ERROR', code: 'MAPPING_FAILED', data: { line: 7 }, message: 'not read' }],
    });
    remote.calls.length = 0;
    const seen = await session.artifacts({ events: true });
    expect(seen).toEqual([
      expect.objectContaining({
        id: 'f1',
        kind: 'file',
        direction: 'in',
        stage: 'parsed',
        status: 'ok',
        ackState: 'none',
        filename: 'orders.edi',
        channel: 'in',
      }),
      expect.objectContaining({
        id: 'd1',
        kind: 'document',
        status: 'error',
        ackState: 'expected',
        errorCode: 'MAPPING_FAILED',
        tenantCode: 'NO_PRICE',
        events: [{ level: 'error', code: 'MAPPING_FAILED', data: { line: '7' } }],
      }),
    ]);
    expect(JSON.stringify(seen)).not.toContain('not read');
    const ops = new Set(remote.calls.map((c) => c.op));
    expect([...ops].sort()).toEqual(['HoldoutArtifact', 'HoldoutArtifactIds', 'HoldoutTrace']);
    await session.close();
  });

  it('WP-608d REQ-API-006 the runner sends its own operations as persisted documents, and the committed manifest lists each one', async () => {
    const remote = fakeRemote();
    const session = await awsTarget(remote).open(setup());
    await session.artifacts();
    await session.close();
    expect(remote.calls.length).toBeGreaterThan(4);
    for (const call of remote.calls) {
      expect(call.body.query).toBeUndefined();
      expect(MANIFEST[String(call.body.documentId)]).toBeDefined();
    }
    const committed = JSON.parse(
      await readFile(new URL('../persisted-documents.json', import.meta.url), 'utf8'),
    );
    // On a difference: pnpm --filter @spur/holdout-runner manifest:update
    expect(committed).toEqual(MANIFEST);
  });

  it('WP-608d CR-037 section 9 an action as a role below admin uses a key the admin makes once for that role', async () => {
    const remote = fakeRemote();
    const session = await awsTarget(remote).open(setup());
    // WP-608g: an action's documents are the runner's own persisted operations.
    for (let i = 0; i < 2; i++) {
      expect(await session.graphql?.('operator', CHANNEL_IDS, {})).toEqual({
        data: { channels: [{ id: 'c-in', code: 'in' }] },
        errors: [],
      });
    }
    const made = remote.calls.filter((c) => c.op === 'HoldoutRoleKey');
    expect(made).toHaveLength(1);
    expect(made[0]?.body.variables).toMatchObject({ scopes: ['operator'] });
    // The action itself went with the operator key, not the admin key.
    const sent = remote.calls.filter((c) => c.op === 'HoldoutChannelIds');
    expect(sent).toHaveLength(2);
    await session.close();
  });

  it('WP-608d AC6 Q-690 no CI workflow runs the aws target', async () => {
    const dir = new URL('../../../.github/workflows/', import.meta.url);
    const files = (await readdir(dir)).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = await readFile(new URL(file, dir), 'utf8');
      expect(text, file).not.toMatch(/--target[\s=]+aws|--target-config/);
    }
  });
});

// WP-608f: twin values from the config, secret references, the scrubber, clean-up and `check`.

/** A WP-522 bundle archive with channel `in` of `type` and `out` of type `mem`. */
function bundleOf(type: string): Uint8Array {
  const channel = (code: string, t: string, direction: string) => ({
    code,
    type: t,
    name: code,
    direction,
    settings: {},
  });
  const none = { partners: [], partnerGroups: [], envelopeProfiles: [], routes: [], rules: [] };
  return buildBundleArchive(
    {
      ...none,
      grammars: [],
      mappings: [],
      codeLists: [],
      channels: [channel('in', type, 'in'), channel('out', 'mem', 'out')],
    },
    {
      bundleId: '0190a8f0-0000-7000-8000-000000000003',
      sourceTenant: 't',
      sourceEnv: 'dev',
      exportedAt: '2026-12-27T00:00:00.000Z',
      scope: 'all',
    },
  ).bytes;
}

/** Writes a scenario whose bundle is a real archive with channel `in` of `type`. */
async function writeTyped(root: string, name: string, type: string, over: Record<string, unknown>) {
  const folder = await writeScenario(root, name, over);
  await writeFile(join(folder, 'bundle.zip'), bundleOf(type));
  return folder;
}

const configWith = (twins: Record<string, unknown>) =>
  parseTargetConfig(JSON.stringify({ ...CONFIG, twins }));

/** `main` with the given target, collecting stdout and stderr; the report file is read back. */
async function cli(
  argv: string[],
  target: () => ReturnType<typeof createAwsTarget>,
  config: AwsTargetConfig,
  env: Record<string, string> = {},
) {
  const configFile = join(await tempRoot(), 'staging.json');
  await writeFile(configFile, JSON.stringify(config));
  const reportFile = join(await tempRoot(), 'report.json');
  const out: string[] = [];
  const err: string[] = [];
  const run = argv[0] === 'run';
  const code = await main(
    [
      ...argv,
      '--target',
      'aws',
      '--target-config',
      configFile,
      ...(run ? ['--report', reportFile] : []),
    ],
    {
      env,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      target: async () => target(),
      run: { pollMs: 10, features: { ...FEATURES, 'step capture': false } },
    },
  );
  const report = run ? await readFile(reportFile, 'utf8').catch(() => '') : '';
  return { code, out: out.join(''), err: err.join(''), report };
}

const SECRET = 'Distinct-Twin-Pw-4711';
const PASSWORD_SECRETS = { secrets: { in: { password: '{twin.password}' } } };

describe('WP-608f aws target: twin values, scrubber, clean-up and check', () => {
  it('WP-608f AC3 section 17 secret values and API keys never reach the report, stdout or stderr of run and check, even when a twin error quotes the password', async () => {
    const printed = capturePrinted();
    const remote = fakeRemote('sftp');
    const env = { B608F_TWIN_PW: SECRET };
    const config = configWith({ sftp: { password: { env: 'B608F_TWIN_PW' } } });
    // A twin whose error text quotes the password: only the scrubber stands between it and the report.
    const leaky = (): TwinDriver => ({
      ...remote.memTwin(),
      prepare: async (_c, secrets) => {
        throw new SetupError(`channel in: login refused for ${secrets.password ?? 'none'}`);
      },
    });
    const target = () =>
      createAwsTarget({
        config,
        env,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { mem: remote.memTwin, sftp: leaky },
      });
    const root = await tempRoot();
    await writeTyped(root, 'quoted', 'sftp', v2(PASSWORD_SECRETS));
    const run = await cli(['run', '--scenarios', root], target, config, env);
    const check = await cli(['check', '--scenarios', root], target, config, env);
    expect(run.code).toBe(1);
    expect(check.code).toBe(0);
    expect(run.out).toContain('quoted: setup failed: channel in: login refused for (secret)');
    const keys = [...remote.tenants.values()].map((t) => t.key);
    expect(keys).toHaveLength(1);
    const all = [run.out, run.err, run.report, check.out, check.err, printed.join('')].join('\n');
    for (const value of [SECRET, ...keys]) expect(all).not.toContain(value);
    // The scenario path is still refused inside the checkout, for check too.
    const inside = await cli(
      ['check', '--scenarios', new URL('.', import.meta.url).pathname],
      target,
      config,
      env,
    );
    expect(inside.code).toBe(2);
  });

  it('WP-608f deliverable 5 a setup that fails after the tenant exists closes it down: channels inactive, every key revoked; a failed clean-up reaches the report', async () => {
    const remote = fakeRemote('sftp');
    const env = { B608F_TWIN_PW: SECRET };
    const config = configWith({ sftp: { password: { env: 'B608F_TWIN_PW' } } });
    const refused = (): TwinDriver => ({
      ...remote.memTwin(),
      prepare: async () => {
        throw new SetupError('channel in: login refused');
      },
    });
    const target = () =>
      createAwsTarget({
        config,
        env,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { mem: remote.memTwin, sftp: refused },
      });
    const root = await tempRoot();
    await writeTyped(root, 'refused', 'sftp', v2(PASSWORD_SECRETS));
    const run = await cli(['run', '--scenarios', root], target, config, env);
    expect(run.code).toBe(1);
    expect(run.out).toContain('refused: setup failed: channel in: login refused');
    const [tenantId] = [...remote.tenants.keys()];
    expect(remote.active.get(tenantId ?? '')).toEqual(new Set());
    const key = remote.tenants.get(tenantId ?? '')?.key ?? '';
    expect(remote.revoked.has(key)).toBe(true);
    expect(JSON.parse(run.report).cleanup).toBeUndefined();
    // The same failure with a clean-up that fails twice: the remains are in the report.
    remote.failing.cleanup = true;
    const again = await cli(['run', '--scenarios', root], target, config, env);
    expect(again.code).toBe(1);
    const line =
      'A/refused: clean-up incomplete: channels possibly still active, API keys possibly not revoked';
    expect(JSON.parse(again.report)).toMatchObject({ cleanup: [line] });
    expect(again.out).toContain(line);
  });

  it('WP-608f Q-881 with runnerHost and runnerPort the product is bound to host and port, while the runner drivers get the runner address', async () => {
    const remote = fakeRemote('sftp');
    const env = { B608F_TWIN_PW: SECRET };
    const config = configWith({
      sftp: {
        host: 'sftp.twin.example.test',
        port: 2222,
        runnerHost: '127.0.0.1',
        runnerPort: 3333,
        password: { env: 'B608F_TWIN_PW' },
      },
    });
    const seen: Record<string, unknown>[] = [];
    const recording = (): TwinDriver => {
      const twin = remote.memTwin();
      return {
        ...twin,
        prepare: async (channel, ...rest) => {
          seen.push({ ...channel.settings });
          return twin.prepare(channel, ...rest);
        },
      };
    };
    const target = () =>
      createAwsTarget({
        config,
        env,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { mem: remote.memTwin, sftp: recording },
      });
    const root = await tempRoot();
    await writeTyped(
      root,
      'addressed',
      'sftp',
      v2({
        ...PASSWORD_SECRETS,
        channels: { in: { settings: { host: '{twin.host}', port: '{twin.port}' } } },
      }),
    );
    await cli(['run', '--scenarios', root], target, config, env);
    const bound = remote.calls
      .filter((c) => c.op === 'HoldoutBind')
      .map((c) => (c.body.variables as { input: { settings?: unknown; active?: boolean } }).input)
      .filter((input) => input.active === undefined);
    expect(bound.map((i) => i.settings)).toEqual([{ host: 'sftp.twin.example.test', port: 2222 }]);
    expect(seen).toEqual([expect.objectContaining({ host: '127.0.0.1', port: 3333 })]);
  });

  it('WP-608f AC5 CR-065 section 4 a token the target has no value for fails the setup before any create-tenant invoke', async () => {
    const remote = fakeRemote('sftp');
    const config = configWith({ sftp: {} });
    const root = await tempRoot();
    await writeTyped(root, 'no-password', 'sftp', v2(PASSWORD_SECRETS));
    const target = () =>
      createAwsTarget({
        config,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { sftp: remote.memTwin, mem: remote.memTwin },
      });
    const run = await cli(['run', '--scenarios', root], target, config);
    expect(run.code).toBe(1);
    expect(run.out).toContain(
      'no-password: setup failed: channel in: {twin.password} has no value on target aws',
    );
    expect(remote.invokes).toEqual([]);
    expect(remote.calls).toEqual([]);
  });

  it('WP-608f AC6 REQ-SEC-005 a scenario that ends closes its tenant down: channels inactive, role keys and then the admin key revoked', async () => {
    const remote = fakeRemote();
    const session = await awsTarget(remote).open(setup());
    await session.graphql?.('operator', CHANNEL_IDS, {});
    remote.calls.length = 0;
    expect(await session.close()).toEqual({ cleanup: [] });
    expect(remote.active.get(session.tenantId)).toEqual(new Set());
    const revokes = remote.calls
      .filter((c) => c.op === 'HoldoutRevokeKey')
      .map((c) => String((c.body.variables as { id: string }).id));
    expect(revokes).toEqual([`role-0-${session.tenantId}`, `admin-${session.tenantId}`]);
    const order = remote.calls.map((c) => c.op).filter((op, i, all) => all.indexOf(op) === i);
    expect(order).toEqual([
      'HoldoutCleanupChannels',
      'HoldoutBind',
      'HoldoutApiKeys',
      'HoldoutRevokeKey',
    ]);
  });

  it('WP-608f AC7 Q-883 a clean-up call that fails twice leaves the result and exit code unchanged and adds a clean-up line, counts and kinds only', async () => {
    const remote = fakeRemote();
    const root = await tempRoot();
    await writeScenario(root, 'orders-pass');
    remote.failing.cleanup = true;
    const result = await cli(['run', '--scenarios', root], () => awsTarget(remote), CONFIG);
    expect(result.code).toBe(0);
    const line =
      'A/orders-pass: clean-up incomplete: channels possibly still active, API keys possibly not revoked';
    expect(result.out).toContain(line);
    expect(result.out).toContain('G6-09');
    const report = JSON.parse(result.report);
    expect(report).toMatchObject({ passed: true, cleanup: [line] });
    expect(report.sets[0]).toMatchObject({ passed: 1, failures: [] });
    // Each call was tried twice.
    const tries = (op: string) => remote.calls.filter((c) => c.op === op).length;
    expect([tries('HoldoutCleanupChannels'), tries('HoldoutApiKeys')]).toEqual([2, 2]);
  });

  it('WP-608f AC8 Q-885 check lists exactly the scenarios run fails at setup, with the same reasons, without a network or AWS call; exit 0, 1 or 2', async () => {
    const remote = fakeRemote('sftp');
    const config = configWith({ sftp: { password: { env: 'B608F_UNSET_VAR' } } });
    const target = () =>
      createAwsTarget({
        config,
        env: {},
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { sftp: remote.memTwin, mem: remote.memTwin },
      });
    const root = await tempRoot();
    const drop = { steps: [{ do: 'drop', channel: 'in', file: 'inbound/orders.edi' }] };
    await writeTyped(
      root,
      'a-feature',
      'mem',
      v2({
        steps: [
          ...drop.steps,
          { do: 'capture', name: 'n', from: { artifact: { kind: 'file' }, field: 'filename' } },
        ],
      }),
    );
    await writeTyped(
      root,
      'b-step',
      'mem',
      v2({ steps: [...drop.steps, { do: 'clock', advanceSeconds: 60 }] }),
    );
    await writeTyped(
      root,
      'c-expect',
      'mem',
      // WP-608g: runs and channels are read on aws; archives need `archives` in the config.
      v2({ expect: { archives: [{ channel: 'in', name: '*' }] } }),
    );
    await writeTyped(
      root,
      'd-tenant',
      'mem',
      v2({ tenant: { settings: { defaultAckSlaMinutes: 60 } } }),
    );
    await writeTyped(root, 'e-type', 'as2', v2());
    await writeTyped(
      root,
      'f-token',
      'sftp',
      v2({ channels: { in: { settings: { hostKeys: '{twin.hostKeys}' } } } }),
    );
    await writeTyped(root, 'g-secret', 'sftp', v2(PASSWORD_SECRETS));
    await writeScenario(root, 'h-runs');
    const expected = [
      'A/a-feature: step capture is not supported by this runner yet',
      'A/b-step: step 2 (clock): not available on target aws',
      'A/c-expect: expect.archives: not available on target aws',
      'A/d-tenant: tenant settings: not available on target aws',
      'A/e-type: channel in: the aws target has no twin for type as2 yet',
      'A/f-token: channel in: {twin.hostKeys} has no value on target aws',
      'A/g-secret: channel in: twins.sftp.password: the variable B608F_UNSET_VAR is not set',
    ];
    const check = await cli(['check', '--scenarios', root], target, config);
    expect(check.out).toBe(`${expected.join('\n')}\n7 of 8 scenarios cannot run on target aws\n`);
    expect(check.code).toBe(1);
    expect(remote.invokes).toEqual([]);
    expect(remote.calls).toEqual([]);
    const run = await cli(['run', '--scenarios', root], target, config);
    const failures = JSON.parse(run.report).sets[0].failures as {
      scenario: string;
      symptoms: string[];
    }[];
    const fromRun = failures.map(
      (f) =>
        `A/${f.scenario}: ${f.symptoms.map((s) => s.replace(/^setup failed: /, '')).join('; ')}`,
    );
    expect(fromRun).toEqual(expected);
    expect(remote.invokes).toHaveLength(1);
    // Exit 0 when all can run, 2 for an invalid scenario.
    const good = await tempRoot();
    await writeScenario(good, 'h-runs');
    expect(await cli(['check', '--scenarios', good, '--set', 'A'], target, config)).toMatchObject({
      code: 0,
      out: '0 of 1 scenarios cannot run on target aws\n',
    });
    await writeScenario(good, 'z-bad', { unknownField: true });
    expect((await cli(['check', '--scenarios', good], target, config)).code).toBe(2);
  });

  it('WP-608f AC9 REQ-API-006 the clean-up operations are persisted documents in the committed manifest', async () => {
    const texts = Object.values(MANIFEST).join('\n');
    for (const op of [
      'HoldoutCleanupChannels',
      'HoldoutApiKeys',
      'HoldoutRevokeKey',
      'HoldoutBind',
    ]) {
      expect(texts).toContain(op);
    }
  });
});

// WP-608i: the CR-065 Amendment 1 `s3` credential tokens on the aws target.

const KEY_ID = 'AKIAB608IDISTINCT01';
const KEY_SECRET = 'B608i/Distinct+Secret-Key-0001';
const KEY_SECRETS = {
  secrets: { in: { accessKeyId: '{twin.accessKeyId}', secretAccessKey: '{twin.secretAccessKey}' } },
  channels: {
    in: {
      settings: { bucket: '{twin.bucket}', region: '{twin.region}', prefix: '{scenario}/in/' },
    },
  },
};
const S3_TWIN = { bucket: 'spur-staging-holdout-twin', region: 'eu-west-1' };

describe('WP-608i aws target: s3 credential tokens', () => {
  /** A config with both keys: the id from a variable, the secret from a file outside both roots. */
  async function keyed(secret = KEY_SECRET) {
    const dir = await tempRoot();
    await writeFile(join(dir, 'secret'), `${secret}\n`);
    return configWith({
      s3: {
        ...S3_TWIN,
        accessKeyId: { env: 'B608I_KEY_ID' },
        secretAccessKey: { file: join(dir, 'secret') },
      },
    });
  }
  const s3Target =
    (
      remote: ReturnType<typeof fakeRemote>,
      config: AwsTargetConfig,
      env: Record<string, string>,
      s3: () => TwinDriver = remote.memTwin,
    ) =>
    () =>
      createAwsTarget({
        config,
        env,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { mem: remote.memTwin, s3 },
      });

  it('WP-608i AC1 CR-065 Amendment 1 the channel secrets get the env and file values of twins.s3', async () => {
    const remote = fakeRemote('s3');
    const env = { B608I_KEY_ID: KEY_ID };
    const config = await keyed();
    const root = await tempRoot();
    await writeTyped(root, 'keyed', 's3', v2(KEY_SECRETS));
    const run = await cli(['run', '--scenarios', root], s3Target(remote, config, env), config, env);
    expect(run.code, run.out).toBe(0);
    const secrets = remote.calls
      .filter((c) => c.op === 'HoldoutSecret')
      .map((c) => c.body.variables);
    expect(secrets).toEqual([
      { id: 'c-in', secret: { accessKeyId: KEY_ID, secretAccessKey: KEY_SECRET } },
    ]);
  });

  it('WP-608i AC4 CR-065 section 4 Q-885 no keys, an unset variable or a file inside the scenario root fails setup before create-tenant; check lists the same reasons with no call', async () => {
    const remote = fakeRemote('s3');
    const root = await tempRoot();
    await writeFile(join(root, 'secret'), `${KEY_SECRET}\n`);
    const cases: [string, AwsTargetConfig, string[]][] = [
      [
        'a-none',
        configWith({ s3: S3_TWIN }),
        [
          'channel in: {twin.accessKeyId} has no value on target aws',
          'channel in: {twin.secretAccessKey} has no value on target aws',
        ],
      ],
      [
        'b-unset',
        configWith({
          s3: {
            ...S3_TWIN,
            accessKeyId: { env: 'B608I_UNSET_VAR' },
            secretAccessKey: { file: join(root, 'secret') },
          },
        }),
        [
          'channel in: twins.s3.accessKeyId: the variable B608I_UNSET_VAR is not set',
          'channel in: twins.s3.secretAccessKey: the file is inside the scenario root',
        ],
      ],
    ];
    for (const [name, config, reasons] of cases) {
      const scenarios = name === 'b-unset' ? root : await tempRoot();
      await writeTyped(scenarios, name, 's3', v2(KEY_SECRETS));
      const target = s3Target(remote, config, {});
      const check = await cli(['check', '--scenarios', scenarios], target, config);
      expect(check.out).toBe(
        `A/${name}: ${reasons.join('; ')}\n1 of 1 scenarios cannot run on target aws\n`,
      );
      expect(check.code).toBe(1);
      const run = await cli(['run', '--scenarios', scenarios], target, config);
      expect(run.code).toBe(1);
      expect(JSON.parse(run.report).sets[0].failures[0].symptoms).toEqual(
        reasons.map((r) => `setup failed: ${r}`),
      );
    }
    expect(remote.invokes).toEqual([]);
    expect(remote.calls).toEqual([]);
  });

  it('WP-608i AC5 AC6 REQ-SEC-001 a temporary key id or the operator own fails setup before create-tenant; neither value is printed', async () => {
    const printed = capturePrinted();
    const remote = fakeRemote('s3');
    const config = await keyed();
    const root = await tempRoot();
    await writeTyped(root, 'guarded', 's3', v2(KEY_SECRETS));
    const temporary = 'ASIAB608ITEMPORARY01';
    const outputs: string[] = [];
    for (const env of [
      { B608I_KEY_ID: temporary } as Record<string, string>,
      { B608I_KEY_ID: KEY_ID, AWS_ACCESS_KEY_ID: KEY_ID },
    ]) {
      const target = s3Target(remote, config, env);
      const run = await cli(['run', '--scenarios', root], target, config, env);
      expect(run.code).toBe(1);
      expect(run.out).toContain(
        "guarded: setup failed: twins.s3.accessKeyId: must be the twin principal's key, not temporary or the operator's",
      );
      const check = await cli(['check', '--scenarios', root], target, config, env);
      expect(check.code).toBe(0);
      outputs.push(run.out, run.err, run.report, check.out, check.err);
    }
    expect(remote.invokes).toEqual([]);
    const all = [...outputs, printed.join('')].join('\n');
    for (const value of [temporary, KEY_ID, KEY_SECRET]) expect(all).not.toContain(value);
  });

  it('WP-608i AC6 REQ-SEC-001 an S3 error text quoting the access key id and the secret reaches no report, stdout or stderr of run and check', async () => {
    const printed = capturePrinted();
    const remote = fakeRemote('s3');
    const env = { B608I_KEY_ID: KEY_ID };
    const config = await keyed();
    // As S3's InvalidAccessKeyId answer quotes the key id: only the scrubber stands in the way.
    const leaky = (): TwinDriver => ({
      ...remote.memTwin(),
      prepare: async (_c, secrets) => {
        throw new SetupError(
          `channel in: InvalidAccessKeyId ${secrets.accessKeyId} with ${secrets.secretAccessKey}`,
        );
      },
    });
    const root = await tempRoot();
    await writeTyped(root, 'quoted', 's3', v2(KEY_SECRETS));
    const target = s3Target(remote, config, env, leaky);
    const run = await cli(['run', '--scenarios', root], target, config, env);
    const check = await cli(['check', '--scenarios', root], target, config, env);
    expect(run.code).toBe(1);
    expect(check.code).toBe(0);
    expect(run.out).toContain(
      'quoted: setup failed: channel in: InvalidAccessKeyId (secret) with (secret)',
    );
    const all = [run.out, run.err, run.report, check.out, check.err, printed.join('')].join('\n');
    for (const value of [KEY_ID, KEY_SECRET]) expect(all).not.toContain(value);
  });
});

// WP-608h: the `as2` twin through Transfer Family, with a fake helper and a memory S3 server.

describe('WP-608h aws target: the as2 twin', () => {
  const AS2_BINDING = {
    channels: {
      in: { settings: { serverId: '{twin.serverId}', agreementId: '{twin.agreementId}' } },
    },
  };

  /** The fake remote with `in` of type `as2`: a transfer is received by its agreement's channel. */
  function as2Remote() {
    const remote = fakeRemote('as2');
    const s3 = new MemoryS3Server({ clock: new TestClock('2026-12-27T10:00:00.000Z') });
    for (const b of [AS2.dropBucket, AS2.receivedBucket]) s3.createBucket(b);
    const transfer = fakeTransfer(async (paths, agreements) => {
      // Spur's server writes into the inbox of the one live agreement; the remote processes it.
      const [agreement] = agreements.values();
      const tenantId = agreement?.baseDirectory.split('/')[3];
      for (const path of paths) {
        const key = path.slice(`/${AS2.dropBucket}/`.length);
        const bytes = s3.readObject(AS2.dropBucket, key) ?? new Uint8Array();
        const name = key.slice(key.lastIndexOf('/') + 1);
        await remote
          .memTwin({ tenantId })
          .drop(
            { id: 'c-in', code: 'in', direction: 'in', type: 'as2', settings: {} },
            {},
            name,
            bytes,
          );
      }
    });
    const config = configWith({ as2: AS2 });
    // The `out` channel is of type `mem`: the remote's twin, beside the config's `as2` twin.
    const target = () =>
      createAwsTarget({
        config,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: {
          ...awsTwinDrivers(config, remote.fetchFn, s3.factory, transfer),
          mem: remote.memTwin,
        },
      });
    return { remote, s3, transfer, config, target };
  }

  it('WP-608h AC1 AC5 REQ-CH-010 an as2 scenario binds the agreement made for it, passes or fails, and its agreement is deleted either way; no id, bucket, key or content is printed', async () => {
    const printed = capturePrinted();
    const { remote, s3, transfer, config, target } = as2Remote();
    const root = await tempRoot();
    await writeTyped(root, 'as2-pass', 'as2', v2(AS2_BINDING));
    const failing = await writeTyped(root, 'as2-fail', 'as2', v2(AS2_BINDING));
    await writeFile(join(failing, 'inbound', 'orders.edi'), 'FAIL');
    const run = await cli(['run', '--scenarios', root], target, config);
    const failures = JSON.parse(run.report).sets[0].failures.map(
      (f: { scenario: string }) => f.scenario,
    );
    expect(failures).toEqual(['as2-fail']);
    // One agreement and one transfer per scenario, each agreement bound and then deleted.
    expect(transfer.transfers).toHaveLength(2);
    for (const t of transfer.transfers) {
      expect(t.connectorId).toBe(AS2.partnerConnectorId);
      expect(t.paths).toEqual([expect.stringMatching(/^\/spur-staging-as2-drop\/drop\/as2-/)]);
    }
    expect(transfer.agreements.size).toBe(0);
    expect(transfer.deletes).toBe(2);
    const bound = remote.calls
      .filter((c) => c.op === 'HoldoutBind')
      .map((c) => (c.body.variables as { input: { settings?: unknown; active?: boolean } }).input)
      .filter((input) => input.active === undefined)
      .map((input) => input.settings as { serverId: string; agreementId: string });
    expect(bound).toHaveLength(2);
    expect(new Set(bound.map((b) => b.agreementId)).size).toBe(2);
    for (const b of bound) {
      expect(b.serverId).toBe(AS2.serverId);
      expect(b.agreementId).toMatch(/^a-[0-9a-f]{17}$/);
    }
    // Both scenario tenants are closed down, and the drop keys are gone.
    for (const tenantId of remote.tenants.keys()) {
      expect(remote.active.get(tenantId)).toEqual(new Set());
    }
    expect(s3.keys(AS2.dropBucket)).toEqual([]);
    // AC5: no Transfer Family id, bucket, key or content in what was printed or reported.
    const all = [run.out, run.err, run.report, printed.join('')].join('\n');
    for (const value of [
      ...Object.values(AS2).filter((v) => v.length > 3 && v !== 'eu-west-1'),
      ...bound.map((b) => b.agreementId),
      'drop/as2-',
      SECRET_PAYLOAD,
    ]) {
      expect(all).not.toContain(value);
    }
  });

  it('WP-608h AC1 an interrupted as2 scenario has its agreement deleted and its tenant closed down', async () => {
    const { remote, transfer, target } = as2Remote();
    const t = target();
    const session = await t.open({
      name: 'as2-interrupted',
      bundle: new Uint8Array([1]),
      secrets: {},
      channels: ['in'],
      bindings: AS2_BINDING.channels,
    });
    expect(transfer.agreements.size).toBe(1);
    // As the CLI does on Ctrl-C.
    await t.close();
    expect(transfer.agreements.size).toBe(0);
    expect(remote.active.get(session.tenantId)).toEqual(new Set());
  });

  it('WP-608h AC1 a setup that fails after the agreement is made deletes it, and a delete that fails twice reaches the report', async () => {
    const { remote, s3, transfer, config } = as2Remote();
    transfer.failing.delete = true;
    // The outbound twin refuses its location: the setup fails after the agreement is made.
    const target = () =>
      createAwsTarget({
        config,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: {
          ...awsTwinDrivers(config, remote.fetchFn, s3.factory, transfer),
          mem: (context) => ({
            ...remote.memTwin(context),
            prepare: async () => {
              throw new SetupError('channel out: login refused');
            },
          }),
        },
      });
    const root = await tempRoot();
    await writeTyped(root, 'as2-left', 'as2', v2(AS2_BINDING));
    const run = await cli(['run', '--scenarios', root], target, config);
    expect(run.code).toBe(1);
    expect(transfer.deletes).toBe(2);
    expect(JSON.parse(run.report).cleanup).toEqual([
      'A/as2-left: clean-up incomplete: 1 as2 agreement not deleted',
    ]);
  });

  it('WP-608h AC6 Q-690 check lists an as2 scenario as not runnable without twins.as2 and runnable with it, with no network or AWS call', async () => {
    const remote = fakeRemote('as2');
    const transfer = fakeTransfer();
    const root = await tempRoot();
    await writeTyped(root, 'as2-bound', 'as2', v2(AS2_BINDING));
    const without = () =>
      createAwsTarget({
        config: CONFIG,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { mem: remote.memTwin },
      });
    const absent = await cli(['check', '--scenarios', root], without, CONFIG);
    expect(absent.out).toBe(
      'A/as2-bound: channel in: the aws target has no twin for type as2 yet\n1 of 1 scenarios cannot run on target aws\n',
    );
    expect(absent.code).toBe(1);
    const config = configWith({ as2: AS2 });
    const withAs2 = () =>
      createAwsTarget({
        config,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: {
          ...awsTwinDrivers(config, remote.fetchFn, undefined, transfer),
          mem: remote.memTwin,
        },
      });
    const present = await cli(['check', '--scenarios', root], withAs2, config);
    expect(present).toMatchObject({ code: 0, out: '0 of 1 scenarios cannot run on target aws\n' });
    expect(remote.invokes).toEqual([]);
    expect(remote.calls).toEqual([]);
    expect(transfer.agreements.size + transfer.transfers.length + transfer.deletes).toBe(0);
  });

  it('WP-608h CR-065 section 1 the as2 tokens fit their direction: {twin.connectorId} on an inbound channel is an invalid scenario', async () => {
    const remote = fakeRemote('as2');
    const config = configWith({ as2: AS2 });
    const root = await tempRoot();
    await writeTyped(
      root,
      'as2-wrong-way',
      'as2',
      v2({ channels: { in: { settings: { connectorId: '{twin.connectorId}' } } } }),
    );
    const target = () => createAwsTarget({ config, invoke: remote.invoke, fetch: remote.fetchFn });
    const check = await cli(['check', '--scenarios', root], target, config);
    expect(check.code).toBe(2);
    expect(check.err).toContain('channels.in: {twin.connectorId} not available for type as2 (in)');
  });

  it('WP-608h AC1 Q-883 an agreement that cannot be deleted after a pass reaches the report; the result stays a pass', async () => {
    const { transfer, target, config } = as2Remote();
    transfer.failing.delete = true;
    const root = await tempRoot();
    await writeTyped(root, 'as2-pass', 'as2', v2(AS2_BINDING));
    const run = await cli(['run', '--scenarios', root], target, config);
    expect(run.code).toBe(0);
    expect(transfer.deletes).toBe(2);
    const line = 'A/as2-pass: clean-up incomplete: 1 as2 agreement not deleted';
    expect(JSON.parse(run.report)).toMatchObject({ passed: true, cleanup: [line] });
    expect(run.out).toContain(line);
  });

  it('WP-608h AC1 review of #383 Ctrl-C with --concurrency 2 and two inbound as2 scenarios closes promptly: the waiting one gives up, every agreement is deleted, both tenants are closed down', async () => {
    const { remote, transfer, target, config } = as2Remote();
    const root = await tempRoot();
    // Expectations that never hold: each scenario stays open until its budget ends.
    const never = {
      ...AS2_BINDING,
      expect: {
        outbound: [
          {
            channel: 'out',
            name: 'never-*.json',
            file: 'expected/order.json',
            compare: 'semantic',
          },
        ],
      },
      timeBudgetSeconds: 3,
    };
    await writeTyped(root, 'as2-a', 'as2', v2(never));
    await writeTyped(root, 'as2-b', 'as2', v2(never));
    const configFile = join(await tempRoot(), 'staging.json');
    await writeFile(configFile, JSON.stringify(config));
    const said: string[] = [];
    const t = target();
    const reportFile = join(await tempRoot(), 'report.json');
    const running = main(
      [
        'run',
        '--scenarios',
        root,
        '--concurrency',
        '2',
        '--target',
        'aws',
        '--target-config',
        configFile,
        '--report',
        reportFile,
      ],
      {
        env: {},
        out: (x) => void said.push(x),
        err: (x) => void said.push(x),
        target: async () => t,
        run: { pollMs: 10 },
      },
    );
    // Both tenants exist and one agreement is held: the other scenario waits for it.
    for (let i = 0; i < 200 && (remote.invokes.length < 2 || transfer.agreements.size < 1); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(remote.invokes, said.join('')).toHaveLength(2);
    expect(transfer.agreements.size).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    // As the CLI's first Ctrl-C does.
    const started = Date.now();
    const closed = await Promise.race([
      t.close().then(() => 'closed'),
      new Promise((r) => setTimeout(() => r('hung'), 2000)),
    ]);
    expect(closed).toBe('closed');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(transfer.agreements.size).toBe(0);
    // The waiting scenario never made one.
    expect(transfer.deletes).toBe(1);
    for (const tenantId of remote.tenants.keys()) {
      expect(remote.active.get(tenantId)).toEqual(new Set());
      expect(remote.revoked.has(remote.tenants.get(tenantId)?.key ?? '')).toBe(true);
    }
    await running;
  });

  it('WP-608h CR-065 section 4 SPEC-Q-907 a scenario with two inbound as2 channels is refused before setup, and check lists it', async () => {
    const remote = fakeRemote('as2');
    const config = configWith({ as2: AS2 });
    const root = await tempRoot();
    const folder = await writeScenario(
      root,
      'as2-two-in',
      v2({
        steps: [
          { do: 'drop', channel: 'in', file: 'inbound/orders.edi' },
          { do: 'drop', channel: 'in2', file: 'inbound/orders.edi' },
        ],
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
        channels: [
          channel('in', 'as2', 'in'),
          channel('in2', 'as2', 'in'),
          channel('out', 'mem', 'out'),
        ],
      },
      {
        bundleId: '0190a8f0-0000-7000-8000-000000000004',
        sourceTenant: 't',
        sourceEnv: 'dev',
        exportedAt: '2026-12-27T00:00:00.000Z',
        scope: 'all',
      },
    ).bytes;
    await writeFile(join(folder, 'bundle.zip'), bundle);
    const target = () =>
      createAwsTarget({
        config,
        invoke: remote.invoke,
        fetch: remote.fetchFn,
        twins: { ...awsTwinDrivers(config, remote.fetchFn), mem: remote.memTwin },
      });
    const reason = 'channel in2: one inbound as2 channel per scenario on target aws';
    const check = await cli(['check', '--scenarios', root], target, config);
    expect(check.out).toBe(`A/as2-two-in: ${reason}\n1 of 1 scenarios cannot run on target aws\n`);
    expect(check.code).toBe(1);
    const run = await cli(['run', '--scenarios', root], target, config);
    expect(run.out).toContain(`as2-two-in: setup failed: ${reason}`);
    expect(remote.invokes).toEqual([]);
  });

  it('WP-608h CR-065 section 1 {twin.serverId} and {twin.agreementId} on an outbound as2 channel are invalid', async () => {
    const remote = fakeRemote('mem');
    const config = configWith({ as2: AS2 });
    const root = await tempRoot();
    const folder = await writeScenario(
      root,
      'as2-out-wrong-way',
      v2({ channels: { out: { settings: { serverId: '{twin.serverId}' } } } }),
    );
    await writeFile(
      join(folder, 'bundle.zip'),
      buildBundleArchive(
        {
          partners: [],
          partnerGroups: [],
          envelopeProfiles: [],
          routes: [],
          rules: [],
          grammars: [],
          mappings: [],
          codeLists: [],
          channels: [
            { code: 'in', type: 'mem', name: 'in', direction: 'in', settings: {} },
            { code: 'out', type: 'as2', name: 'out', direction: 'out', settings: {} },
          ],
        },
        {
          bundleId: '0190a8f0-0000-7000-8000-000000000005',
          sourceTenant: 't',
          sourceEnv: 'dev',
          exportedAt: '2026-12-27T00:00:00.000Z',
          scope: 'all',
        },
      ).bytes,
    );
    const target = () => createAwsTarget({ config, invoke: remote.invoke, fetch: remote.fetchFn });
    const check = await cli(['check', '--scenarios', root], target, config);
    expect(check.code).toBe(2);
    expect(check.err).toContain('channels.out: {twin.serverId} not available for type as2 (out)');
  });
});
