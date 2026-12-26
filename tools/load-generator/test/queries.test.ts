import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.ts';
import { documentIds, queryRequest, runQueries } from '../src/queries.ts';
import { parseIntakeSummary, parseQuerySummary } from '../src/report/summary.ts';
import { simClock } from './sim-clock.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A stand-in API: records each request and answers with `answer(body)`. */
async function api(answer: (body: Record<string, unknown>) => [number, unknown]) {
  const seen: { headers: IncomingMessage['headers']; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      // JSON for GraphQL; the intake test posts EDIFACT.
      const body = text.startsWith('{') ? JSON.parse(text) : {};
      seen.push({ headers: req.headers, body });
      const [status, json] = answer(body);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const MANIFEST = {
  'sha256:aaa1':
    'query ArtifactList($filter: ArtifactFilter!) { artifacts(filter: $filter) { pageInfo { hasNextPage } } }',
  bbb2: 'query PaletteArtifacts($q: String!) { x }',
  'sha256:ccc3': '  query Dashboard($from: DateTime!) { stats }',
  'sha256:ddd4': 'query ArtifactListOld { y }',
};
const WINDOW = { from: '2026-09-27T00:00:00.000Z', to: '2026-12-26T00:00:00.000Z' };
const deps = { fetch, now: () => performance.now(), sleep: (ms: number) => sleep(ms) };

describe('the console query mix (NFR-04 harness, AC2)', () => {
  it('NFR-04 AC2 operations are found by name in the manifest and only their ids are sent', () => {
    expect(documentIds(MANIFEST)).toEqual({
      list: 'sha256:aaa1',
      search: 'sha256:bbb2',
      stats: 'sha256:ccc3',
    });
    expect(() =>
      documentIds(MANIFEST, { list: 'Nope', search: 'PaletteArtifacts', stats: 'Dashboard' }),
    ).toThrow('The manifest has no query Nope');
  });

  it('NFR-04 AC2 six lists, three searches and one stats query in every ten, the same per seed', () => {
    const kinds = Array.from({ length: 20 }, (_, n) => queryRequest(n, WINDOW, '1')[0]);
    expect(kinds.filter((k) => k === 'list')).toHaveLength(12);
    expect(kinds.filter((k) => k === 'search')).toHaveLength(6);
    expect(kinds.filter((k) => k === 'stats')).toHaveLength(2);
    expect(queryRequest(7, WINDOW, '1')).toEqual(queryRequest(7, WINDOW, '1'));
    expect(queryRequest(7, WINDOW, '1')[1]).toMatchObject({
      q: expect.stringMatching(/^PO-\d{7}$/),
    });
    expect(queryRequest(1, WINDOW, '1')[1]).toMatchObject({ filter: WINDOW, first: 50 });
    expect(queryRequest(9, WINDOW, '1')[1]).toEqual({ ...WINDOW, bucket: 'DAY' });
  });

  it('NFR-04 AC2 runs at the target rate with the API key and reports latency per kind and failures', async () => {
    // Searches answer with GraphQL errors: each one is a failed query.
    const server = await api((body) =>
      body.documentId === 'sha256:bbb2'
        ? [200, { errors: [{ message: 'x' }] }]
        : [200, { data: {} }],
    );
    const summary = await runQueries(
      {
        url: server.url,
        apiKey: 'test-only-key',
        documents: documentIds(MANIFEST),
        rate: 50,
        durationSeconds: 0.4,
        window: WINDOW,
        seed: '1',
        maxInFlight: 4,
      },
      deps,
    );
    expect(summary).toMatchObject({ kind: 'queries', requests: 20, errors: 6 });
    expect(summary.elapsedSeconds).toBeGreaterThanOrEqual(0.4);
    expect(summary.latencyMs.list?.count).toBe(12);
    expect(summary.latencyMs.stats?.p95).toBeGreaterThan(0);
    expect(server.seen).toHaveLength(20);
    for (const { headers, body } of server.seen) {
      expect(headers.authorization).toBe('Bearer test-only-key');
      expect(Object.keys(body).sort()).toEqual(['documentId', 'variables']);
    }
    // The report reads what it wrote.
    expect(parseQuerySummary(JSON.parse(JSON.stringify(summary)), 's.json')).toEqual(summary);
  });

  it('NFR-04 AC2 the query sender starts query n at n / rate seconds on a simulated clock, however slow the answers', async () => {
    const clock = simClock();
    const started: number[] = [];
    // Each answer takes 200 ms, four times the 50 ms between queries at 20 a second.
    const fakeFetch = (async () => {
      started.push(clock.now());
      await clock.sleep(200);
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const summary = await clock.drive(
      runQueries(
        {
          url: 'http://api.invalid/graphql',
          apiKey: 'test-only',
          documents: { list: 'sha256:l', search: 'sha256:s', stats: 'sha256:t' },
          rate: 20,
          durationSeconds: 10,
          window: { from: '2026-12-01T00:00:00Z', to: '2026-12-26T00:00:00Z' },
          seed: 'rate',
          maxInFlight: 64,
        },
        { fetch: fakeFetch, now: clock.now, sleep: clock.sleep },
      ),
    );
    expect(started).toEqual(Array.from({ length: 200 }, (_, n) => n * 50));
    expect(summary).toMatchObject({ requests: 200, errors: 0, targetRate: 20 });
    // The last query starts at 9.95 s and is answered at 10.15 s.
    expect(summary.elapsedSeconds).toBe(10.15);
    expect(summary.latencyMs.list?.p95).toBe(200);
  });

  it('NFR-04 AC2 spur-load queries writes the summary the report reads; a bad manifest is a usage error', async () => {
    const server = await api(() => [200, { data: {} }]);
    const dir = await mkdtemp(join(tmpdir(), 'spur-queries-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const manifest = join(dir, 'm.json');
    await writeFile(manifest, JSON.stringify(MANIFEST));
    const out: string[] = [];
    const io = {
      env: {},
      out: (t: string) => out.push(t),
      err: (t: string) => out.push(t),
      ...deps,
      wallClock: () => new Date('2026-12-26T00:00:00.000Z'),
    };
    const file = join(dir, 'queries.json');
    const args = ['queries', '--url', `${server.url}/graphql`, '--api-key', 'k', '--manifest'];
    const run = [...args, manifest, '--rate', '20', '--duration', '0.5', '--summary', file];
    expect(await main(run, io)).toBe(0);
    const summary = parseQuerySummary(JSON.parse(await readFile(file, 'utf8')), file);
    expect(summary.requests).toBe(10);
    expect(out.join('')).toContain('10 queries in');
    expect(server.seen[9]?.body.variables).toMatchObject({ to: '2026-12-26T00:00:00.000Z' });
    await writeFile(manifest, JSON.stringify({ 'sha256:a': 'query Other { x }' }));
    expect(await main([...args, manifest], io)).toBe(2);
    expect(out.join('')).toContain('The manifest has no query ArtifactList');
  });

  it('NFR-01 NFR-02 spur-load --channel http --summary writes the intake summary the report reads', async () => {
    const server = await api(() => [202, {}]);
    const dir = await mkdtemp(join(tmpdir(), 'spur-intake-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'steady.json');
    const out: string[] = [];
    const io = {
      env: {},
      out: (t: string) => out.push(t),
      err: (t: string) => out.push(t),
      ...deps,
      wallClock: () => new Date('2026-12-26T00:00:00.000Z'),
    };
    const args = ['--channel', 'http', '--url', `${server.url}/inbound/t/c`, '--api-key', 'k'];
    expect(await main([...args, '--rate', '20', '--duration', '0.5', '--summary', file], io)).toBe(
      0,
    );
    const json = JSON.parse(await readFile(file, 'utf8'));
    expect(parseIntakeSummary(json, file)).toMatchObject({ filesSent: 10, errors: 0 });
    expect(json).toMatchObject({ startedAt: '2026-12-26T00:00:00.000Z' });
  });
});
