import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryTrackingStore, MemorySearchIndex } from '@spur/adapters-local';
import type { TrackingStore } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type LoadCliIo, main } from '../src/cli.ts';
import { observeFile } from '../src/commands.ts';
import { checkFileSize, fileOfSize } from '../src/file-size.ts';
import { guardAwsResources, openSearch, openStores, RefusedTarget } from '../src/stores.ts';

const END = new Date('2026-12-26T00:00:00.000Z');
const T = '01940000-0000-7000-8000-00000000000a';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-load-cmd-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function cliIo(over: Partial<LoadCliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: LoadCliIo = {
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    now: () => 0,
    wallClock: () => END,
    sleep: async () => undefined,
    ...over,
  };
  return { io, out, err };
}

const memoryStores = (search = new MemorySearchIndex()) => ({
  tracking: createMemoryTrackingStore(),
  search,
  close: async () => undefined,
});

/** Resource variables as the CDK names them for one environment; no endpoint is ever called. */
const resources = (env: string): Record<string, string> => ({
  SPUR_AWS_REGION: 'eu-west-1',
  SPUR_DYNAMODB_TABLE: `spur-${env}-tracking`,
  SPUR_S3_BUCKET: `spur-${env}-payloads`,
  SPUR_OPENSEARCH_URL: `https://search-spur-${env}-search-abc123.eu-west-1.es.amazonaws.com`,
  ...Object.fromEntries(
    ['ingest', 'process', 'flush', 'deliver'].map((q) => [
      `SPUR_SQS_${q.toUpperCase()}_URL`,
      `https://sqs.eu-west-1.amazonaws.com/123456789012/spur-${env}-${q}`,
    ]),
  ),
});
const STAGING = resources('staging');
const TEST_ENV = resources('test');
const PROD = resources('prod');

describe('staging commands refuse AWS without consent (AC6, Q-690)', () => {
  const required: Record<string, string[]> = {
    'seed-index': ['--tenants', '1', '--docs', '10'],
    report: ['--tenant', T, '--steady-run', '2026-12-25T00:00:00Z/2026-12-26T00:00:00Z'],
    'file-size': ['--tenant', T, '--channel', 'folder', '--folder', '/nonexistent'],
  };
  it.each(Object.keys(required))(
    'AC6 Q-690 %s refuses --target aws without --env and --confirm',
    async (command) => {
      for (const extra of [
        [],
        ['--env', 'staging'],
        ['--confirm'],
        ['--env', 'prod', '--confirm'],
        ['--env', 'production', '--confirm'],
      ]) {
        const openSearch = vi.fn();
        const openStores = vi.fn();
        const openTarget = vi.fn();
        const { io, err } = cliIo({ openSearch, openStores, openTarget });
        const args = [command, ...(required[command] ?? []), '--target', 'aws', ...extra];
        expect(await main(args, io)).toBe(2);
        expect(err.join('')).toContain(
          'Refused: --target aws needs --env test|staging and --confirm',
        );
        expect(openSearch).not.toHaveBeenCalled();
        expect(openStores).not.toHaveBeenCalled();
        expect(openTarget).not.toHaveBeenCalled();
      }
    },
  );

  it('AC6 with --env and --confirm the seeder opens the aws index for that environment', async () => {
    const search = new MemorySearchIndex();
    const openSearch = vi.fn(async () => ({ search, close: async () => undefined }));
    const { io, out } = cliIo({ openSearch });
    const args = ['seed-index', '--target', 'aws', '--env', 'staging', '--confirm'];
    expect(await main([...args, '--tenants', '2', '--docs', '25', '--days', '3'], io)).toBe(0);
    expect(openSearch).toHaveBeenCalledWith({ target: 'aws', env: 'staging' }, {});
    expect(out.join('')).toContain('seeded 25 documents for 2 tenants over 3 days');
  });

  it('AC6 Q-690 no CI workflow assumes an AWS role or runs a load command against AWS', () => {
    const dir = join(import.meta.dirname, '../../../.github/workflows');
    for (const name of ['ci.yml', 'nightly.yml', 'codec-bench.yml', 'script-bench.yml']) {
      const text = readFileSync(join(dir, name), 'utf8');
      expect(text, name).not.toMatch(/configure-aws-credentials|role-to-assume|--target aws/);
    }
    for (const name of ['ci.yml', 'nightly.yml', 'codec-bench.yml', 'script-bench.yml']) {
      const text = readFileSync(join(dir, name), 'utf8');
      expect(text, name).not.toMatch(/seed-index|spur-load|pnpm load/);
    }
    expect(readFileSync(join(dir, 'deploy.yml'), 'utf8')).not.toMatch(/spur-load|pnpm load/);
  });
});

describe('seed-index, report and file-size commands', () => {
  it('NFR-04 seed-index validates its options and seeds the local index by default', async () => {
    const search = new MemorySearchIndex();
    const openSearch = vi.fn(async () => ({ search, close: async () => undefined }));
    const { io } = cliIo({ openSearch });
    expect(await main(['seed-index', '--docs', '0'], io)).toBe(2);
    expect(await main(['seed-index', '--tenant-ids', 'nope'], io)).toBe(2);
    expect(await main(['seed-index', '--tenant-ids', T, '--docs', '5', '--days', '1'], io)).toBe(0);
    expect(openSearch).toHaveBeenCalledWith({ target: 'local' }, {});
    const page = await search.query(
      T,
      { from: '2026-12-25T00:00:00Z', to: END.toISOString() },
      { first: 10 },
    );
    expect(page.items).toHaveLength(5);
  });

  it('NFR-02 NFR-03 AC7 report reads the window through the stores and writes the Markdown report', async () => {
    const stores = memoryStores();
    const run = await stores.tracking.createRun(T, {
      id: '01940000-0000-7000-8000-0000000000e1',
      trigger: 'event',
      startedAt: '2026-12-25T10:00:00.000Z',
    });
    const inbound = await stores.tracking.createArtifact(T, {
      id: '01940000-0000-7000-8000-0000000000f1',
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: run.id,
    });
    const outbound = await stores.tracking.createArtifact(T, {
      id: '01940000-0000-7000-8000-0000000000f2',
      kind: 'file',
      direction: 'out',
      stage: 'sent',
      status: 'ok',
      runId: run.id,
    });
    // Sent at 3 s; the later write at 4 s (updatedAt) is not the send (SPEC-Q-840).
    await stores.tracking.appendEvents(T, outbound.id, [
      { at: '2026-12-25T10:00:03.000Z', level: 'info', code: 'SENT', message: 'The file was sent' },
    ]);
    await stores.search.upsert([
      { ...inbound, createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:00.000Z' },
      {
        ...outbound,
        parentIds: [inbound.id],
        createdAt: '2026-12-25T10:00:01.000Z',
        updatedAt: '2026-12-25T10:00:04.000Z',
      },
    ]);
    const dir = await tempDir();
    const summary = join(dir, 'burst.json');
    await writeFile(
      summary,
      JSON.stringify({
        kind: 'intake',
        targetRate: 1,
        filesSent: 1,
        errors: 0,
        elapsedSeconds: 30,
        plannedSeconds: 30,
        sendWindowSeconds: 29,
        latencyMs: { p50: 1, p95: 1, p99: 1, max: 1 },
      }),
    );
    const dlq = join(dir, 'dlq.json');
    await writeFile(dlq, JSON.stringify({ ingest: 0, deliver: 0 }));
    const { io, out } = cliIo({ openStores: vi.fn(async () => stores) });
    const code = await main(
      [
        'report',
        '--tenant',
        T,
        '--burst-run',
        '2026-12-25T00:00:00Z/2026-12-26T00:00:00Z',
        '--burst',
        summary,
        '--dlq',
        dlq,
        '--machine',
        'test runner',
        '--out',
        dir,
      ],
      io,
    );
    // A 30 s burst is not the NFR-02 profile.
    expect(code).toBe(1);
    const written = (await readdir(dir)).filter((f) => f.startsWith('load-'));
    expect(written).toEqual(['load-local-2026-12-26.md']);
    const text = await readFile(join(dir, written[0] as string), 'utf8');
    expect(text).toContain('Machine: test runner');
    expect(text).toContain('## Receive to sent, burst run (NFR-03)');
    expect(text).toContain('p50 3000 ms, p95 3000 ms, p99 3000 ms');
    expect(text).toContain('Inbound files 1, sent 1, missing 0');
    expect(text).toContain('not G6 evidence');
    expect(out.join('')).toContain(join(dir, 'load-local-2026-12-26.md'));
    expect(await main(['report', '--tenant', T, '--burst-run', 'yesterday'], io)).toBe(2);
    expect(
      await main(['report', '--tenant', T, '--steady-run', '2026-12-25T00:00:00Z/x'], io),
    ).toBe(2);
    // No run window at all.
    expect(await main(['report', '--tenant', T], io)).toBe(2);
    // A summary that is not one is a usage error naming the file, not a crash.
    const bad = join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify({ kind: 'queries' }));
    const w = ['--burst-run', '2026-12-25T00:00:00Z/2026-12-26T00:00:00Z'];
    expect(await main(['report', '--tenant', T, ...w, '--burst', bad], io)).toBe(2);
  });

  it('NFR-06 file-size sends a file at the cap and one byte over and records each outcome', async () => {
    const sent: { name: string; size: number }[] = [];
    const results = await checkFileSize({
      channel: 'folder',
      cap: 4_096,
      seed: '1',
      target: {
        send: async (name, bytes) => {
          sent.push({ name, size: bytes.length });
        },
        close: async () => undefined,
      },
      observe: async (name) => (name.includes('over') ? 'FILE_TOO_LARGE' : 'sent'),
    });
    expect(sent.map((s) => s.size)).toEqual([4_096, 4_097]);
    expect(results).toEqual([
      { channel: 'folder', size: 'cap', bytes: 4_096, outcome: 'sent' },
      { channel: 'folder', size: 'cap+1', bytes: 4_097, outcome: 'FILE_TOO_LARGE' },
    ]);
    // A send the twin refuses with 413 is the outcome itself.
    const refused = await checkFileSize({
      channel: 'http',
      cap: 4_096,
      seed: '1',
      target: {
        send: async (_name, bytes) => {
          if (bytes.length > 4_096) throw new Error('http-in answered 413');
        },
        close: async () => undefined,
      },
      observe: async () => 'sent',
    });
    expect(refused.map((r) => r.outcome)).toEqual(['sent', 'FILE_TOO_LARGE']);
    const file = fileOfSize(4_096, '1');
    expect(file.toString('latin1')).toMatch(/^UNA:\+\.\? 'UNB\+.*UNZ\+1\+S\d+'\n+$/s);
    expect(() => fileOfSize(10, '1')).toThrow(/smaller than/);
  });

  it('NFR-06 the file-size command observes each file through the stores', async () => {
    const dir = await tempDir();
    const stores = memoryStores();
    const { io, out } = cliIo({ openStores: vi.fn(async () => stores) });
    const args = ['file-size', '--tenant', T, '--channel', 'folder', '--folder', dir];
    expect(await main([...args, '--cap', '2048', '--timeout', '1', '--json'], io)).toBe(1);
    const files = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile());
    expect(files.map((f) => f.name).sort()).toEqual(['nfr06-at-cap-1.edi', 'nfr06-over-cap-1.edi']);
    // Nothing processes the folder here: no artifact, so both are refused at receive.
    expect(JSON.parse(out.join(''))).toMatchObject([
      { size: 'cap', bytes: 2048, outcome: 'refused' },
      { size: 'cap+1', bytes: 2049, outcome: 'refused' },
    ]);
  });
});

describe('command edges', () => {
  it('AC6 the aws stores need their variables; nothing is called at build', async () => {
    const staging = { target: 'aws' as const, env: 'staging' as const };
    await expect(openSearch(staging, {})).rejects.toThrow(/SPUR_OPENSEARCH_URL is not set/);
    const env = { SPUR_OPENSEARCH_URL: STAGING.SPUR_OPENSEARCH_URL, SPUR_AWS_REGION: 'eu-west-1' };
    const opened = await openSearch(staging, env);
    expect(opened.search).toBeDefined();
    await opened.close();
    await expect(openStores(staging, {})).rejects.toBeInstanceOf(RefusedTarget);
    // Every resource named for staging passes the guard; the adapters then want the rest.
    await expect(openStores(staging, STAGING)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('AC6 Q-690 production-named resources are refused with --env staging, and never opened', async () => {
    const report = [
      'report',
      '--tenant',
      T,
      '--steady-run',
      '2026-12-25T00:00:00Z/2026-12-26T00:00:00Z',
      '--target',
      'aws',
      '--env',
      'staging',
      '--confirm',
    ];
    const seed = ['seed-index', '--target', 'aws', '--env', 'staging', '--confirm'];
    for (const [args, env] of [
      [report, PROD],
      [seed, PROD],
      // One production variable among staging ones is enough.
      [report, { ...STAGING, SPUR_DYNAMODB_TABLE: 'spur-prod-tracking' }],
      [report, { ...STAGING, SPUR_SQS_DELIVER_URL: PROD.SPUR_SQS_DELIVER_URL as string }],
      // Resources of another environment, or a declared production environment.
      [report, TEST_ENV],
      [report, { ...STAGING, SPUR_ENV: 'prod' }],
      [
        seed,
        {
          ...STAGING,
          SPUR_OPENSEARCH_URL: 'https://search-other-domain.eu-west-1.es.amazonaws.com',
        },
      ],
    ] as const) {
      const { io, err } = cliIo({ env: { ...env } });
      expect(await main([...args], io), JSON.stringify(env)).toBe(2);
      expect(err.join('')).toMatch(/Refused: --env staging does not match the resources/);
    }
    const { io, err } = cliIo({ env: { ...PROD } });
    expect(await main([...report], io)).toBe(2);
    expect(err.join('')).toContain('SPUR_DYNAMODB_TABLE names a production resource');
    expect(() => guardAwsResources(PROD, 'staging', [])).toThrow(RefusedTarget);
    expect(() => guardAwsResources(STAGING, 'staging', ['SPUR_DYNAMODB_TABLE'])).not.toThrow();
    expect(() => guardAwsResources(TEST_ENV, 'test', ['SPUR_DYNAMODB_TABLE'])).not.toThrow();
  });

  it('AC6 Q-690 the local target refuses a non-loopback search endpoint such as an AWS domain', async () => {
    const local = { target: 'local' as const };
    const env = { SPUR_OPENSEARCH_URL: STAGING.SPUR_OPENSEARCH_URL };
    await expect(openSearch(local, env)).rejects.toBeInstanceOf(RefusedTarget);
    await expect(openStores(local, env)).rejects.toBeInstanceOf(RefusedTarget);
    const { io, err } = cliIo({ env });
    expect(await main(['seed-index', '--tenants', '1', '--docs', '1'], io)).toBe(2);
    expect(err.join('')).toContain('--target local reads only a loopback SPUR_OPENSEARCH_URL');
  });

  it('AC7 report reads every export and refuses unreadable input', async () => {
    const dir = await tempDir();
    const write = async (name: string, json: unknown) => {
      await writeFile(join(dir, name), JSON.stringify(json));
      return join(dir, name);
    };
    const lag = await write('lag.json', { MetricDataResults: [{ Values: [1] }] });
    const cold = await write('cold.json', { MetricDataResults: [{ Values: [700] }] });
    const sizes = await write('sizes.json', [
      { channel: 'http', size: 'cap', bytes: 1, outcome: 'sent' },
      { channel: 'http', size: 'cap+1', bytes: 2, outcome: 'FILE_TOO_LARGE' },
    ]);
    const { io, out, err } = cliIo({ openStores: vi.fn(async () => memoryStores()) });
    const run = [
      'report',
      '--tenant',
      T,
      '--steady-run',
      '2026-12-25T00:00:00Z/2026-12-26T00:00:00Z',
    ];
    const args = [...run, '--index-lag', lag, '--cold-start', cold, '--file-size', sizes];
    // No artifact in the window: NFR-03 has no sample and fails.
    expect(await main([...args, '--out', dir], io)).toBe(1);
    expect(out.join('')).toContain('NFR-05 pass, NFR-06 pass, NFR-11 pass');
    expect(await main([...run, '--dlq', join(dir, 'missing.json')], io)).toBe(2);
    expect(err.join('')).toContain(`Cannot read JSON from ${join(dir, 'missing.json')}`);
    expect(await main([...run, '--unknown'], io)).toBe(2);
    expect(await main([...run, '--target', 'gcp'], io)).toBe(2);
  });

  it('NFR-06 file-size writes its results for the report and prints them', async () => {
    const dir = await tempDir();
    const target = { send: async () => undefined, close: vi.fn(async () => undefined) };
    const { io, out } = cliIo({
      openStores: vi.fn(async () => memoryStores()),
      openTarget: vi.fn(async () => target),
    });
    const file = join(dir, 'sizes.json');
    const args = [
      'file-size',
      '--tenant',
      T,
      '--channel',
      'http',
      '--url',
      'http://127.0.0.1:9/in',
    ];
    expect(await main([...args, '--cap', '2048', '--timeout', '1', '--out', file], io)).toBe(1);
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveLength(2);
    expect(out.join('')).toContain('http cap (2048 bytes): refused');
    expect(target.close).toHaveBeenCalled();
    expect(await main(['file-size', '--tenant', T, '--channel', 'http'], io)).toBe(2);
  });

  it('NFR-06 a file is sent when an outbound file sent later comes from it; an error is its code', async () => {
    const search = new MemorySearchIndex();
    const doc = (id: string, fields: Record<string, unknown>) => ({
      tenantId: T,
      id,
      kind: 'file' as const,
      direction: 'in' as const,
      stage: 'received' as const,
      status: 'ok' as const,
      test: false,
      runId: id,
      parentIds: [] as string[],
      attempt: 0,
      ackState: 'none' as const,
      version: 1,
      createdAt: '2026-12-25T23:00:00.000Z',
      updatedAt: '2026-12-25T23:00:00.000Z',
      ...fields,
    });
    const ids = (n: number) => `01940000-0000-7000-8000-${String(n).padStart(12, '0')}`;
    const docs = [
      doc(ids(1), { filename: 'a.edi' }),
      doc(ids(2), { kind: 'document', stage: 'parsed', parentIds: [ids(1)] }),
      doc(ids(3), { direction: 'out', stage: 'sent', parentIds: [ids(2)] }),
      doc(ids(4), {
        filename: 'b.edi',
        status: 'error',
        error: { code: 'PARSE_SYNTAX', message: 'x' },
      }),
    ];
    await search.upsert(docs);
    const tracking = {
      getArtifact: async (_t: string, id: string) => docs.find((d) => d.id === id) ?? null,
    } as unknown as TrackingStore;
    const { io } = cliIo();
    expect(await observeFile({ search, tracking }, T, 'a.edi', io, 1)).toBe('sent');
    expect(await observeFile({ search, tracking }, T, 'b.edi', io, 1)).toBe('PARSE_SYNTAX');
  });
});
