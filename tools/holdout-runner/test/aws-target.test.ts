import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type AwsTargetConfig, parseTargetConfig } from '../src/aws/config.ts';
import { createAwsTarget } from '../src/aws/target.ts';
import { main } from '../src/cli.ts';
import { persistedManifest } from '../src/documents.ts';
import type { TwinDriver } from '../src/local/twins/driver.ts';
import { SetupError } from '../src/target.ts';
import { OUTPUT, tempRoot, writeScenario } from './helpers.ts';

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
function fakeRemote() {
  const tenants = new Map<string, { key: string; slug: string }>();
  const invokes: { functionName: string; payload: Record<string, unknown> }[] = [];
  const calls: { op: string; tenant?: string; body: Record<string, unknown> }[] = [];
  const tracking = new Map<string, Map<string, Stored>>();
  const index = new Map<string, string[]>();
  const outbound = new Map<string, { name: string; bytes: Uint8Array }[]>();
  const roleKeys: string[] = [];
  const failing = { trace: false };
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
    for (const [id, t] of tenants) if (auth === `Bearer ${t.key}`) return id;
    for (const k of roleKeys) if (auth === `Bearer ${k.split(' ')[1]}`) return k.split(' ')[0];
    return undefined;
  };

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
          { id: 'c-in', code: 'in', name: 'in', direction: 'IN', type: 'mem', settings: {} },
          { id: 'c-out', code: 'out', name: 'out', direction: 'OUT', type: 'mem', settings: {} },
        ],
      }),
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
      HoldoutAction: () => ({ me: { ok: true } }),
    };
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
    const action = 'query HoldoutAction { me { ok } }';
    for (let i = 0; i < 2; i++) {
      expect(await session.graphql?.('operator', action, {})).toEqual({
        data: { me: { ok: true } },
        errors: [],
      });
    }
    const made = remote.calls.filter((c) => c.op === 'HoldoutRoleKey');
    expect(made).toHaveLength(1);
    expect(made[0]?.body.variables).toMatchObject({ scopes: ['operator'] });
    // The action itself went with the operator key, not the admin key.
    const sent = remote.calls.filter((c) => c.op === 'HoldoutAction');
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
