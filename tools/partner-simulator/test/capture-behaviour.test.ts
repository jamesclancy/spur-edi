import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import { createHttpOutAdapter, httpOutSettingsSchema } from '@spur/channels';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { BehaviourTable, CaptureStore, type CaptureSummary } from '../src/capture.ts';
import { startSimulatorService } from '../src/service.ts';
import { WebhookInbox } from '../src/webhook.ts';
import { flatfile, onCleanup, tempDir, testContext } from './helpers.ts';

type Reply = { status: number; body: Buffer } | { dropped: string };

/** One request; a connection closed without an answer resolves as `dropped`. */
function call(url: string, path: string, method: string, body?: string): Promise<Reply> {
  return new Promise((resolve) => {
    const req = request(new URL(path, url), { method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve({ dropped: error.code ?? 'error' }));
    req.end(body);
  });
}

const status = (reply: Reply): number | string => ('status' in reply ? reply.status : 'dropped');
const json = (reply: Reply): unknown =>
  'body' in reply ? JSON.parse(reply.body.toString('utf8')) : undefined;
const list = async (url: string, prefix: string): Promise<CaptureSummary[]> =>
  (json(await call(url, `/_captures?prefix=${prefix}`, 'GET')) as { captures: CaptureSummary[] })
    .captures;
const setBehaviour = (url: string, prefix: string, behaviour: unknown) =>
  call(url, `/_captures/behaviour?prefix=${prefix}`, 'PUT', JSON.stringify(behaviour));

async function service(captures?: CaptureStore) {
  const root = await tempDir();
  const webhooks = new WebhookInbox();
  const s = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [flatfile()],
    webhooks,
    ...(captures ? { captures } : {}),
    context: (seed) => testContext(root, { seed, webhooks }),
  });
  onCleanup(() => s.close());
  return s;
}

describe('capture area behaviours (WP-408c)', () => {
  it('AC1 REQ-CH-009 status 503 times 2: two 503 answers, then 200; all three listed with answeredStatus', async () => {
    const s = await service();
    const set = await setBehaviour(s.url, '/capture/flaky/', { status: 503, times: 2 });
    expect(status(set)).toBe(200);
    expect(json(set)).toEqual({
      prefix: '/capture/flaky/',
      status: 503,
      times: 2,
      delayMs: 0,
      drop: false,
    });
    const answers: (number | string)[] = [];
    for (const n of [1, 2, 3])
      answers.push(status(await call(s.url, `/capture/flaky/${n}`, 'POST', 'x')));
    expect(answers).toEqual([503, 503, 200]);
    expect((await list(s.url, '/capture/flaky/')).map((c) => [c.path, c.answeredStatus])).toEqual([
      ['/capture/flaky/1', 503],
      ['/capture/flaky/2', 503],
      ['/capture/flaky/3', 200],
    ]);
    // The behaviour ended by itself.
    expect(json(await call(s.url, '/_captures/behaviour', 'GET'))).toEqual({ behaviours: [] });
  });

  it('AC1 the longest matching prefix applies; times null lasts until deleted', async () => {
    const s = await service();
    await setBehaviour(s.url, '/capture/p/', { status: 500 });
    await setBehaviour(s.url, '/capture/p/inner/', { status: 429, times: 1 });
    expect(status(await call(s.url, '/capture/p/inner/1', 'PUT', 'x'))).toBe(429);
    expect(status(await call(s.url, '/capture/p/inner/2', 'PUT', 'x'))).toBe(500);
    expect(status(await call(s.url, '/capture/p/other', 'PUT', 'x'))).toBe(500);
    expect(status(await call(s.url, '/capture/p/other', 'PUT', 'x'))).toBe(500);
    expect(json(await call(s.url, '/_captures/behaviour', 'GET'))).toEqual({
      behaviours: [{ prefix: '/capture/p/', status: 500, times: null, delayMs: 0, drop: false }],
    });
  });

  it('WP-717 AC5 REQ-CH-009 a behaviour on the exact path /a does not apply to /a/b or /ab', async () => {
    const s = await service();
    const at = (path: string, behaviour: unknown) =>
      call(s.url, `/_captures/behaviour?path=${path}`, 'PUT', JSON.stringify(behaviour));
    const set = await at('/capture/x/a', { status: 503 });
    expect(status(set)).toBe(200);
    expect(json(set)).toEqual({
      path: '/capture/x/a',
      status: 503,
      times: null,
      delayMs: 0,
      drop: false,
    });
    expect(status(await call(s.url, '/capture/x/a/b', 'POST', 'x'))).toBe(200);
    expect(status(await call(s.url, '/capture/x/ab', 'POST', 'x'))).toBe(200);
    expect(status(await call(s.url, '/capture/x/a', 'POST', 'x'))).toBe(503);
    // An exact path wins over a prefix that also takes it; the prefix still takes the rest.
    await setBehaviour(s.url, '/capture/x/', { status: 500 });
    expect(status(await call(s.url, '/capture/x/a', 'POST', 'x'))).toBe(503);
    expect(status(await call(s.url, '/capture/x/a/b', 'POST', 'x'))).toBe(500);
    expect(json(await call(s.url, '/_captures/behaviour', 'GET'))).toEqual({
      behaviours: [
        { prefix: '/capture/x/', status: 500, times: null, delayMs: 0, drop: false },
        { path: '/capture/x/a', status: 503, times: null, delayMs: 0, drop: false },
      ],
    });
    // DELETE by path ends only that behaviour; prefix and path together are refused.
    expect(json(await call(s.url, '/_captures/behaviour?path=/capture/x/a', 'DELETE'))).toEqual({
      deleted: true,
    });
    expect(status(await call(s.url, '/capture/x/a', 'POST', 'x'))).toBe(500);
    expect(
      status(
        await call(s.url, '/_captures/behaviour?path=/capture/x/a&prefix=/capture/x/', 'PUT', '{}'),
      ),
    ).toBe(400);
    expect(status(await at('/webhooks/a', { status: 500 }))).toBe(400);
    // A times-limited exact behaviour ends by itself.
    const table = new BehaviourTable();
    table.set({ path: '/capture/t' }, { status: 503, times: 1, delayMs: 0, drop: false });
    expect(table.take('/capture/t/u')).toBeUndefined();
    expect(table.take('/capture/t')?.status).toBe(503);
    expect(table.take('/capture/t')).toBeUndefined();
  });

  it('AC1 the behaviours API rejects bad prefixes, bodies and methods', async () => {
    const s = await service();
    expect(status(await setBehaviour(s.url, '/webhooks/', { status: 500 }))).toBe(400);
    expect(status(await setBehaviour(s.url, '/capture/a/', { status: 99 }))).toBe(400);
    expect(status(await setBehaviour(s.url, '/capture/a/', { status: 600 }))).toBe(400);
    expect(status(await setBehaviour(s.url, '/capture/a/', { times: 0 }))).toBe(400);
    expect(status(await setBehaviour(s.url, '/capture/a/', { delayMs: 300_001 }))).toBe(400);
    expect(status(await setBehaviour(s.url, '/capture/a/', { other: 1 }))).toBe(400);
    expect(
      status(await call(s.url, '/_captures/behaviour?prefix=/capture/a/', 'PUT', 'not json')),
    ).toBe(400);
    expect(status(await call(s.url, '/_captures/behaviour', 'POST', '{}'))).toBe(405);
    // Nothing was set: the capture area answers normally.
    expect(status(await call(s.url, '/capture/a/1', 'POST', 'x'))).toBe(200);
  });

  it('SPEC-Q-405 a 1xx status is refused with 400, because it can never be a final answer', async () => {
    const s = await service();
    for (const code of [100, 101, 102, 103, 199]) {
      expect(status(await setBehaviour(s.url, '/capture/info/', { status: code }))).toBe(400);
    }
    expect(json(await call(s.url, '/_captures/behaviour', 'GET'))).toEqual({ behaviours: [] });
    expect(status(await setBehaviour(s.url, '/capture/info/', { status: 200 }))).toBe(200);
  });

  it("AC1 a request refused with 413 does not use up a behaviour's times", async () => {
    const s = await service(new CaptureStore({ maxCount: 100, maxBytes: 200 }));
    await setBehaviour(s.url, '/capture/big/', { status: 503, times: 1 });
    // The body fits the byte bound alone, but not with its path and headers.
    expect(status(await call(s.url, '/capture/big/1', 'POST', 'x'.repeat(195)))).toBe(413);
    expect(await list(s.url, '/capture/big/')).toEqual([]);
    expect(status(await call(s.url, '/capture/big/2', 'POST', 'x'))).toBe(503);
    expect(status(await call(s.url, '/capture/big/3', 'POST', 'x'))).toBe(200);
  });

  it('AC1 the table is bounded and counts each request once', () => {
    const table = new BehaviourTable();
    const b = { status: 503, times: 2, delayMs: 0, drop: false };
    table.set('/capture/x/', b);
    expect(table.take('/capture/x/1')?.status).toBe(503);
    expect(table.take('/capture/y/1')).toBeUndefined();
    expect(table.take('/capture/x/2')?.status).toBe(503);
    expect(table.take('/capture/x/3')).toBeUndefined();
    table.set('/capture/p/', { ...b, times: 1 });
    expect(table.peek('/capture/p/1')?.status).toBe(503);
    expect(table.peek('/capture/p/1')?.status).toBe(503);
    expect(table.take('/capture/p/1')?.status).toBe(503);
    expect(table.peek('/capture/p/1')).toBeUndefined();
    for (let i = 0; i < 1000; i++) expect(table.set(`/capture/${i}/`, b)).toBe(true);
    expect(table.set('/capture/one-more/', b)).toBe(false);
    expect(table.set('/capture/0/', { ...b, status: 500 })).toBe(true);
  });

  it('AC2 REQ-CH-009 delayMs 2000 delays the answer by at least 2 seconds', async () => {
    const s = await service();
    await setBehaviour(s.url, '/capture/slow/', { delayMs: 2000, times: 1 });
    const started = performance.now();
    const reply = await call(s.url, '/capture/slow/1', 'POST', 'x');
    expect(performance.now() - started).toBeGreaterThanOrEqual(2000);
    expect(status(reply)).toBe(200);
    expect((await list(s.url, '/capture/slow/'))[0]?.answeredStatus).toBe(200);
  }, 10_000);

  it('AC2 REQ-CH-009 drop true closes the connection without an answer; the request is still captured', async () => {
    const s = await service();
    await setBehaviour(s.url, '/capture/cut/', { drop: true, times: 1 });
    const reply = await call(s.url, '/capture/cut/1', 'POST', 'x');
    expect(reply).toEqual({ dropped: expect.any(String) });
    expect(status(await call(s.url, '/capture/cut/2', 'POST', 'x'))).toBe(200);
    expect((await list(s.url, '/capture/cut/')).map((c) => c.answeredStatus)).toEqual([null, 200]);
  });

  it('AC2 closing the service ends a delay in progress', async () => {
    const s = await service();
    await setBehaviour(s.url, '/capture/long/', { delayMs: 300_000 });
    const pending = call(s.url, '/capture/long/1', 'POST', 'x');
    await new Promise((r) => setTimeout(r, 100));
    await s.close();
    expect(await pending).toEqual({ dropped: expect.any(String) });
  });

  it('AC3 a behaviour on /capture/a/ does not affect /capture/b/; DELETE ends it at once', async () => {
    const s = await service();
    await setBehaviour(s.url, '/capture/a/', { status: 503 });
    expect(status(await call(s.url, '/capture/a/1', 'POST', 'x'))).toBe(503);
    expect(status(await call(s.url, '/capture/b/1', 'POST', 'x'))).toBe(200);
    expect(status(await call(s.url, '/capture/ab/1', 'POST', 'x'))).toBe(200);
    const deleted = await call(s.url, '/_captures/behaviour?prefix=/capture/a/', 'DELETE');
    expect(json(deleted)).toEqual({ deleted: true });
    expect(status(await call(s.url, '/capture/a/2', 'POST', 'x'))).toBe(200);
    expect(json(await call(s.url, '/_captures/behaviour?prefix=/capture/a/', 'DELETE'))).toEqual({
      deleted: false,
    });
  });

  describe('http-out against the simulator (AC4)', () => {
    const TENANT = '0190a8f0-0000-7000-8000-000000000001';
    const bytes = Buffer.from('ISA*00*~');

    async function send(s: { url: string }, path: string, extra: Record<string, unknown> = {}) {
      const clock = new TestClock('2026-12-24T10:00:00.000Z');
      const adapter = createHttpOutAdapter({
        clock,
        sleep: async () => {},
        destinations: { enforce: false, allowedNetworks: [] },
      });
      const settings = httpOutSettingsSchema.parse({ url: `${s.url}${path}`, ...extra });
      const channel: CompiledChannel = {
        id: '0190a8f0-0000-7000-8000-0000000000e1',
        code: 'partner-out',
        name: 'Partner HTTP',
        direction: 'out',
        type: 'http-out',
        settings: settings as CompiledChannel['settings'],
        secretRef: 'channel/http-out',
        timezone: 'UTC',
        archive: false,
      };
      const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
      return adapter.send(
        {
          tenantId: TENANT,
          channel,
          runId: '0190a8f0-0000-7000-8000-0000000000f0',
          clock,
          logger,
          signal: new AbortController().signal,
        },
        {
          artifactId: '0190a8f0-0000-7000-8000-0000000000a9',
          filename: 'INVOIC_1.edi',
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          open: async () => Readable.from([bytes]),
        },
        settings,
        {},
      );
    }

    it('AC4 REQ-CH-009 status 400 on its path fails the http-out delivery with CHANNEL_REJECTED', async () => {
      const s = await service();
      await setBehaviour(s.url, '/capture/rejecting/', { status: 400 });
      const error: unknown = await send(s, '/capture/rejecting/in').then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: 'CHANNEL_REJECTED' });
      expect((await list(s.url, '/capture/rejecting/')).map((c) => c.answeredStatus)).toEqual([
        400,
      ]);
    });

    it('AC4 REQ-CH-009 status 503 times 2 is retried and recovers: delivered on the third attempt', async () => {
      const s = await service();
      await setBehaviour(s.url, '/capture/recover/', { status: 503, times: 2 });
      await send(s, '/capture/recover/in', { maxRetries: 3 });
      expect((await list(s.url, '/capture/recover/')).map((c) => c.answeredStatus)).toEqual([
        503, 503, 200,
      ]);
    });
  });
});
