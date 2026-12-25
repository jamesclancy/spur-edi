import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPTURE_MAX_BODY_BYTES,
  CaptureStore,
  type CaptureSummary,
  captureCost,
} from '../src/capture.ts';
import { parseSimEnv } from '../src/env.ts';
import { startSimulatorService } from '../src/service.ts';
import { WebhookInbox } from '../src/webhook.ts';
import { flatfile, onCleanup, tempDir, testContext } from './helpers.ts';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function call(
  url: string,
  path: string,
  method: string,
  body?: Buffer | string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, url), { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = (reply: Reply): unknown => JSON.parse(reply.body.toString('utf8'));
const list = async (url: string, query: string): Promise<CaptureSummary[]> =>
  (json(await call(url, `/_captures${query}`, 'GET')) as { captures: CaptureSummary[] }).captures;

async function service(captures?: CaptureStore, clock = { t: 1000 }) {
  const root = await tempDir();
  const webhooks = new WebhookInbox();
  const s = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [flatfile()],
    webhooks,
    ...(captures ? { captures } : {}),
    context: (seed) => testContext(root, { seed, webhooks }),
    now: () => clock.t,
  });
  onCleanup(() => s.close());
  return { s, webhooks };
}

/** A body whose bytes vary, so a byte-for-byte comparison means something. */
const pattern = (size: number): Buffer => {
  const b = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + (i >> 8)) & 0xff;
  return b;
};

describe('capture area (WP-408b)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('AC1 REQ-CH-009 a PUT and a POST under /capture/ are answered, listed and read back byte for byte', async () => {
    const clock = { t: 1000 };
    const { s } = await service(undefined, clock);
    const putBody = pattern(4096);
    const postBody = Buffer.from('ISA*00*~binary\u0000\u00ff', 'latin1');
    const put = await call(
      s.url,
      '/capture/partner-a/inbound/orders.x12?run=7&x=a%20b',
      'PUT',
      putBody,
      {
        'Content-Type': 'application/edi-x12',
        'X-Filename': 'orders.x12',
      },
    );
    expect(put.status).toBe(200);
    const putReply = json(put) as { received: boolean; id: string };
    expect(putReply).toEqual({ received: true, id: expect.any(String) });
    clock.t = 2000;
    const post = await call(s.url, '/capture/b/deep/er/path', 'POST', postBody, {
      Authorization: 'Bearer dev-only-token',
    });
    expect(post.status).toBe(200);
    const postId = (json(post) as { id: string }).id;
    expect(postId).not.toBe(putReply.id);

    const [a] = await list(s.url, '?prefix=/capture/partner-a/');
    expect(a).toMatchObject({
      id: putReply.id,
      method: 'PUT',
      path: '/capture/partner-a/inbound/orders.x12',
      query: 'run=7&x=a%20b',
      size: 4096,
      receivedAt: 1000,
    });
    expect(a?.headers).toMatchObject({
      'content-type': 'application/edi-x12',
      'x-filename': 'orders.x12',
    });
    expect(Object.keys(a?.headers ?? {}).every((n) => n === n.toLowerCase())).toBe(true);
    const b = await list(s.url, '?prefix=/capture/b/');
    expect(b).toEqual([
      expect.objectContaining({
        id: postId,
        method: 'POST',
        path: '/capture/b/deep/er/path',
        query: '',
      }),
    ]);
    expect(b[0]?.headers.authorization).toBe('Bearer dev-only-token');
    expect(b[0]).not.toHaveProperty('body');

    // Default prefix: the whole capture area, oldest first; `since` filters by receive time.
    expect((await list(s.url, '')).map((c) => c.id)).toEqual([putReply.id, postId]);
    expect((await list(s.url, '?since=1500')).map((c) => c.id)).toEqual([postId]);

    const putBack = await call(s.url, `/_captures/${putReply.id}/body`, 'GET');
    expect(putBack.status).toBe(200);
    expect(putBack.body.equals(putBody)).toBe(true);
    expect((await call(s.url, `/_captures/${postId}/body`, 'GET')).body.equals(postBody)).toBe(
      true,
    );
  });

  it('AC1 the read-back API rejects bad queries, unknown ids and methods, and is not shadowed', async () => {
    const { s } = await service();
    expect((await call(s.url, '/_captures?since=-1', 'GET')).status).toBe(400);
    expect((await call(s.url, '/_captures?prefix=capture', 'GET')).status).toBe(400);
    expect((await call(s.url, '/_captures?other=1', 'GET')).status).toBe(400);
    expect((await call(s.url, '/_captures/nope/body', 'GET')).status).toBe(404);
    expect((await call(s.url, '/_captures/nope', 'GET')).status).toBe(404);
    expect((await call(s.url, '/_captures', 'POST', '{}')).status).toBe(405);
    const get = await call(s.url, '/capture/x', 'GET');
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST, PUT');
    // A capture path that looks like the control API is still just a capture.
    expect((await call(s.url, '/capture/_captures', 'POST', 'x')).status).toBe(200);
    expect(await list(s.url, '?prefix=/capture/_captures')).toHaveLength(1);
  });

  it('AC2 DELETE /_captures?prefix=/capture/a/ removes only captures under that prefix', async () => {
    const { s } = await service();
    for (const path of ['/capture/a/1', '/capture/a/2/3', '/capture/ab/1', '/capture/b/a/1']) {
      expect((await call(s.url, path, 'POST', path)).status).toBe(200);
    }
    const deleted = await call(s.url, '/_captures?prefix=/capture/a/', 'DELETE');
    expect(json(deleted)).toEqual({ deleted: 2 });
    expect((await list(s.url, '')).map((c) => c.path)).toEqual(['/capture/ab/1', '/capture/b/a/1']);
  });

  it('WP-408d AC1 REQ-CH-009 a capture delete by path leaves longer paths and answers the count', async () => {
    const { s } = await service();
    for (const path of ['/capture/a', '/capture/ab', '/capture/a', '/capture/a/1']) {
      expect((await call(s.url, path, 'POST', path)).status).toBe(200);
    }
    const deleted = await call(s.url, '/_captures?path=/capture/a', 'DELETE');
    expect(deleted.status).toBe(200);
    expect(json(deleted)).toEqual({ deleted: 2 });
    expect((await list(s.url, '')).map((c) => c.path)).toEqual(['/capture/ab', '/capture/a/1']);
    const none = await call(s.url, '/_captures?path=/capture/a', 'DELETE');
    expect(json(none)).toEqual({ deleted: 0 });
  });

  it('WP-408d AC1 REQ-CH-009 with captures on /capture/a and /capture/ab, a delete by path /capture/a answers 1', async () => {
    const { s } = await service();
    for (const path of ['/capture/a', '/capture/ab']) {
      expect((await call(s.url, path, 'POST', path)).status).toBe(200);
    }
    expect(json(await call(s.url, '/_captures?path=/capture/a', 'DELETE'))).toEqual({
      deleted: 1,
    });
    expect((await list(s.url, '')).map((c) => c.path)).toEqual(['/capture/ab']);
  });

  it('WP-408d AC2 REQ-CH-009 a list by path holds only that exact path, since still applies', async () => {
    const clock = { t: 1000 };
    const { s } = await service(undefined, clock);
    for (const path of ['/capture/a', '/capture/ab', '/capture/a/1']) {
      expect((await call(s.url, path, 'POST', path)).status).toBe(200);
    }
    clock.t = 2000;
    expect((await call(s.url, '/capture/a?filename=x', 'PUT', 'later')).status).toBe(200);
    const exact = await list(s.url, '?path=/capture/a');
    expect(exact.map((c) => [c.path, c.receivedAt])).toEqual([
      ['/capture/a', 1000],
      ['/capture/a', 2000],
    ]);
    expect((await list(s.url, '?path=/capture/a&since=1500')).map((c) => c.query)).toEqual([
      'filename=x',
    ]);
    expect(await list(s.url, '?path=/capture/')).toEqual([]);
  });

  it('WP-408d AC2 prefix and path together, or a path not starting with /, answer 400', async () => {
    const { s } = await service();
    expect((await call(s.url, '/capture/a', 'POST', 'x')).status).toBe(200);
    for (const method of ['GET', 'DELETE']) {
      const both = await call(s.url, '/_captures?prefix=/capture/&path=/capture/a', method);
      expect(both.status).toBe(400);
      expect((await call(s.url, '/_captures?path=capture/a', method)).status).toBe(400);
      expect((await call(s.url, '/_captures?path=', method)).status).toBe(400);
    }
    expect(await list(s.url, '')).toHaveLength(1);
  });

  it('WP-408d AC1 AC2 the store lists and deletes by exact path, keeping its byte count', () => {
    const store = new CaptureStore();
    const add = (path: string) =>
      store.add({
        method: 'POST',
        path,
        query: '',
        headers: {},
        body: Buffer.from(path),
        receivedAt: 1,
      });
    add('/capture/a');
    add('/capture/ab');
    const before = store.size.bytes;
    expect(store.list({ path: '/capture/a' }).map((c) => c.path)).toEqual(['/capture/a']);
    expect(store.list('/capture/a').map((c) => c.path)).toEqual(['/capture/a', '/capture/ab']);
    expect(store.delete({ path: '/capture/a' })).toBe(1);
    expect(store.size).toEqual({
      count: 1,
      bytes:
        before -
        captureCost({
          path: '/capture/a',
          query: '',
          headers: {},
          body: Buffer.from('/capture/a'),
        }),
    });
    expect(store.list({ path: '/capture/ab' })).toHaveLength(1);
  });

  it('AC3 a 20 MB body is captured whole; a body over 50 MB gets 413 and is not listed', async () => {
    const { s } = await service();
    const big = pattern(20 * 1024 * 1024);
    const ok = await call(s.url, '/capture/big/20mb', 'PUT', big);
    expect(ok.status).toBe(200);
    const { id } = json(ok) as { id: string };
    expect(await list(s.url, '?prefix=/capture/big/')).toEqual([
      expect.objectContaining({ id, size: big.length }),
    ]);
    expect((await call(s.url, `/_captures/${id}/body`, 'GET')).body.equals(big)).toBe(true);

    const atCap = await call(
      s.url,
      '/capture/cap/exact',
      'POST',
      Buffer.alloc(CAPTURE_MAX_BODY_BYTES),
    );
    expect(atCap.status).toBe(200);
    const over = await call(
      s.url,
      '/capture/over/50mb',
      'POST',
      Buffer.alloc(CAPTURE_MAX_BODY_BYTES + 1),
    );
    expect(over.status).toBe(413);
    expect(await list(s.url, '?prefix=/capture/over/')).toEqual([]);
  }, 60_000);

  it('AC4 the store drops the oldest captures at its count bound', () => {
    const store = new CaptureStore({ maxCount: 3, maxBytes: 1_000_000 });
    const ids = [1, 2, 3, 4, 5].map(
      (n) =>
        store.add({
          method: 'POST',
          path: `/capture/${n}`,
          query: '',
          headers: {},
          body: Buffer.from(String(n)),
          receivedAt: n,
        })?.id,
    );
    expect(store.list('/capture/').map((c) => c.id)).toEqual(ids.slice(2));
    expect(store.size.count).toBe(3);
  });

  it('AC4 the store drops the oldest captures at its byte bound, counting path, query and headers', () => {
    const store = new CaptureStore({ maxCount: 100, maxBytes: 100 });
    const entry = (n: number, size: number) => ({
      method: 'PUT' as const,
      path: `/capture/${n}`,
      query: 'q=1',
      headers: { 'x-a': 'b' },
      body: Buffer.alloc(size),
      receivedAt: n,
    });
    expect(captureCost(entry(1, 10))).toBe(10 + 10 + 3 + 4);
    store.add(entry(1, 40));
    store.add(entry(2, 40));
    expect(store.size.count).toBe(1);
    expect(store.list('/capture/').map((c) => c.path)).toEqual(['/capture/2']);
    expect(store.size.bytes).toBe(captureCost(entry(2, 40)));
    // A capture larger than the whole bound is refused and drops nothing.
    expect(store.add(entry(3, 200))).toBeUndefined();
    expect(store.size.count).toBe(1);
    expect(store.delete('/capture/')).toBe(1);
    expect(store.size).toEqual({ count: 0, bytes: 0 });
  });

  it('AC4 the service stays within the configured bound when sent past it', async () => {
    const maxBytes = 4 * 1024 * 1024;
    const captures = new CaptureStore({ maxCount: 1000, maxBytes });
    const { s } = await service(captures);
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const reply = await call(s.url, `/capture/flood/${i}`, 'POST', Buffer.alloc(512 * 1024, i));
      expect(reply.status).toBe(200);
      ids.push((json(reply) as { id: string }).id);
      expect(captures.size.bytes).toBeLessThanOrEqual(maxBytes);
    }
    const kept = await list(s.url, '?prefix=/capture/flood/');
    expect(kept.length).toBe(7);
    expect(kept.map((c) => c.id)).toEqual(ids.slice(-7));
    // 20 MB was sent; the service holds only its own copies of the kept bodies, within 4 MB.
    expect(captures.size.bytes).toBeGreaterThan(maxBytes - 600 * 1024);
    // A body larger than the byte bound itself is refused, and the store is untouched.
    expect(
      (await call(s.url, '/capture/flood/huge', 'POST', Buffer.alloc(maxBytes + 1))).status,
    ).toBe(413);
    expect((await list(s.url, '?prefix=/capture/flood/')).map((c) => c.id)).toEqual(ids.slice(-7));
  });

  it('AC4 the bounds come from the environment with safe defaults', () => {
    expect(parseSimEnv({})).toMatchObject({
      SPUR_SIM_CAPTURE_MAX_COUNT: 1000,
      SPUR_SIM_CAPTURE_MAX_BYTES: 256 * 1024 * 1024,
    });
    expect(
      parseSimEnv({ SPUR_SIM_CAPTURE_MAX_COUNT: '5', SPUR_SIM_CAPTURE_MAX_BYTES: '1024' }),
    ).toMatchObject({ SPUR_SIM_CAPTURE_MAX_COUNT: 5, SPUR_SIM_CAPTURE_MAX_BYTES: 1024 });
    expect(() => parseSimEnv({ SPUR_SIM_CAPTURE_MAX_BYTES: '0' })).toThrow(
      'Invalid simulator settings: SPUR_SIM_CAPTURE_MAX_BYTES',
    );
  });

  it('AC5 persona webhook paths, POST /runs and GET /health work beside the capture area', async () => {
    const { s, webhooks } = await service();
    expect(json(await call(s.url, '/health', 'GET'))).toEqual({ status: 'ok' });
    const hook = await call(s.url, '/webhooks/flatfile', 'POST', '{"orderNumber":"1"}');
    expect(json(hook)).toEqual({ received: true });
    expect(webhooks.since('/webhooks/flatfile', 0)).toHaveLength(1);
    expect(await list(s.url, '?prefix=/')).toEqual([]);
    expect((await call(s.url, '/capture', 'POST', 'x')).status).toBe(404);
  });

  it('AC6 the simulator logs no body content and no header values', async () => {
    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => capture(args.join(' ')));
    }
    const { s } = await service(new CaptureStore({ maxCount: 10, maxBytes: 64 }));
    await call(s.url, '/capture/log/1', 'POST', 'BODY-SECRET-123', {
      'x-secret': 'HEADER-SECRET-456',
    });
    await call(s.url, '/capture/log/2', 'POST', 'BODY-SECRET-123'.repeat(10), {
      authorization: 'Basic HEADER-SECRET-456',
    });
    await call(s.url, '/_captures', 'GET');
    await call(s.url, '/webhooks/flatfile', 'POST', 'BODY-SECRET-123');
    const all = written.join('\n');
    expect(all).not.toContain('BODY-SECRET');
    expect(all).not.toContain('HEADER-SECRET');
  });
});
