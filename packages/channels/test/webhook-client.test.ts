import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isSpurError, type SpurError } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWebhookClient,
  type DestinationPolicy,
  type DestinationResolver,
  destinationRefusalOf,
  resolveChecked,
  WEBHOOK_ANSWER_LIMIT_BYTES,
  webhookSignature,
  webhookSignedHeaders,
} from '../src/destination/index.ts';
import { HttpTwin } from './http-twin.ts';

const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };

async function failure(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('WP-713 the alert webhook client (CR-042, REQ-SEC-012)', () => {
  let twin: HttpTwin;
  beforeEach(async () => {
    twin = await new HttpTwin().start();
  });
  afterEach(async () => {
    await twin.close();
  });

  it('WP-713 AC5 posts the JSON body and resolves on a 2xx answer (policy off)', async () => {
    const client = createWebhookClient(OFF);
    await client.postJson(`${twin.url}/partner`, { text: 'hello', spur: { rule: 'r' } }, 5_000);
    await client.close();
    expect(twin.seen).toHaveLength(1);
    expect(twin.seen[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(twin.seen[0]?.body.toString() ?? '')).toEqual({
      text: 'hello',
      spur: { rule: 'r' },
    });
  });

  it('WP-713 AC6 a 500 or a 3xx is CHANNEL_REJECTED and a redirect is not followed', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [
      { status: 500, body: 'secret text from the remote' },
      { status: 302, headers: { location: `${twin.url}/elsewhere` } },
    ];
    const rejected = await failure(client.postJson(`${twin.url}/partner`, {}, 5_000));
    expect(rejected).toMatchObject({ code: 'CHANNEL_REJECTED', details: { status: 500 } });
    expect(JSON.stringify(rejected)).not.toContain('secret text');
    const moved = await failure(client.postJson(`${twin.url}/partner`, {}, 5_000));
    expect(moved).toMatchObject({ code: 'CHANNEL_REJECTED', details: { status: 302 } });
    expect(twin.seen.map((s) => s.path)).toEqual(['/partner', '/partner']);
    await client.close();
  });

  it('WP-713 AC6 a remote that does not answer in time is CHANNEL_UNREACHABLE', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [{ status: 200, delayMs: 1_000 }];
    const error = await failure(client.postJson(`${twin.url}/partner`, {}, 100));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    await client.close();
  });

  it('WP-713 AC6 an aborted signal ends the request early as CHANNEL_UNREACHABLE', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [{ status: 200, delayMs: 2_000 }];
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = performance.now();
    const error = await failure(
      client.postJson(`${twin.url}/partner`, {}, 5_000, controller.signal),
    );
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(performance.now() - started).toBeLessThan(1_000);
    await client.close();
  });

  it('WP-713 AC5 REQ-SEC-012 under an enforced policy http:// is refused before any connection', async () => {
    const client = createWebhookClient(ON);
    const error = await failure(client.postJson(`${twin.url}/partner`, {}, 5_000));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).not.toContain(twin.url);
    expect(twin.seen).toHaveLength(0);
    await client.close();
  });

  it('WP-713 AC5 REQ-SEC-012 a host that resolves to a private address is refused, not sent', async () => {
    const reasons: string[] = [];
    const resolve: DestinationResolver = async () => [{ address: '10.0.0.5', family: 4 }];
    const client = createWebhookClient(ON, { resolve, onRefused: (r) => reasons.push(r) });
    const error = await failure(client.postJson('https://hooks.partner.test/x', {}, 5_000));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(destinationRefusalOf(error)).toBeDefined();
    expect(reasons).toEqual(['private-use']);
    await client.close();
  });

  it('WP-713 AC13 REQ-SEC-012 DNS rebinding: public at check time, private at connect time, is refused', async () => {
    let lookups = 0;
    const resolve: DestinationResolver = async () => {
      lookups += 1;
      return [{ address: lookups === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    };
    // An earlier check (as at save time) sees the public address and passes.
    await expect(resolveChecked(ON, 'hooks.partner.test', { resolve })).resolves.toHaveLength(1);
    const client = createWebhookClient(ON, { resolve });
    const error = await failure(client.postJson('https://hooks.partner.test/x', {}, 5_000));
    expect(destinationRefusalOf(error)?.reason).toBe('loopback');
    expect(lookups).toBe(2);
    await client.close();
  });
});

describe('WP-813 the signed event webhook POST (REQ-SEC-017)', () => {
  let twin: HttpTwin;
  beforeEach(async () => {
    twin = await new HttpTwin().start();
  });
  afterEach(async () => {
    await twin.close();
  });

  it('WP-813 AC1 REQ-SEC-017 sends the body as given with the signing headers', async () => {
    const client = createWebhookClient(OFF);
    const body = '{"version":1,"events":[]}';
    const headers = webhookSignedHeaders('d-1', 1_767_002_400, body, ['s-new', 's-old']);
    expect(await client.postSigned(`${twin.url}/partner`, body, headers, 5_000)).toEqual({
      status: 200,
    });
    await client.close();
    const seen = twin.seen[0];
    expect(seen?.body.toString()).toBe(body);
    expect(seen?.headers['spur-webhook-id']).toBe('d-1');
    expect(seen?.headers['spur-webhook-timestamp']).toBe('1767002400');
    expect(seen?.headers['spur-webhook-signature']).toBe(
      `v1=${webhookSignature('s-new', 'd-1', 1_767_002_400, body)}, v1=${webhookSignature('s-old', 'd-1', 1_767_002_400, body)}`,
    );
    expect(seen?.headers['content-type']).toBe('application/json');
  });

  it('WP-813 AC3 REQ-SEC-012 a 3xx answer is returned as its status and not followed', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [{ status: 307, headers: { location: `${twin.url}/elsewhere` } }];
    const answer = await client.postSigned(`${twin.url}/partner`, '{}', {}, 5_000);
    expect(answer.status).toBe(307);
    expect(twin.seen.map((s) => s.path)).toEqual(['/partner']);
    await client.close();
  });

  it('WP-813 AC5 REQ-SEC-017 a 64 KiB answer is not read: the call returns at once with its status', async () => {
    const slow = await slowAnswer({ status: 500, totalBytes: 64 * 1024, chunkBytes: 1024 });
    const client = createWebhookClient(OFF);
    try {
      const started = performance.now();
      expect(await client.postSigned(slow.url, '{}', {}, 5_000)).toEqual({ status: 500 });
      expect(performance.now() - started).toBeLessThan(2_000);
      await vi.waitFor(() => expect(slow.closed()).toBe(true));
      // Its length is over the cap, so the client closes without reading the body.
      expect(slow.written()).toBeLessThanOrEqual(WEBHOOK_ANSWER_LIMIT_BYTES);
    } finally {
      await client.close();
      await slow.close();
    }
  });

  it('WP-813 AC5 REQ-SEC-017 a slow endless answer is read up to 4 KiB, then the connection closes', async () => {
    const slow = await slowAnswer({ status: 200, chunkBytes: 1024 });
    const client = createWebhookClient(OFF);
    try {
      const started = performance.now();
      expect(await client.postSigned(slow.url, '{}', {}, 5_000)).toEqual({ status: 200 });
      // 1 KiB every 20 ms: about 100 ms to pass 4 KiB, against 2.6 s for the 128 KiB default.
      expect(performance.now() - started).toBeLessThan(2_000);
      await vi.waitFor(() => expect(slow.closed()).toBe(true));
      // The chunk that passes the cap is the last one read.
      expect(slow.written()).toBeLessThanOrEqual(WEBHOOK_ANSWER_LIMIT_BYTES + 2 * 1024);
      expect(WEBHOOK_ANSWER_LIMIT_BYTES).toBe(4096);
    } finally {
      await client.close();
      await slow.close();
    }
  });

  it('WP-813 AC5 REQ-SEC-017 a receiver that does not answer in time is cut', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [{ status: 200, delayMs: 2_000 }];
    const started = performance.now();
    const error = await failure(client.postSigned(`${twin.url}/partner`, '{}', {}, 100));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(performance.now() - started).toBeLessThan(1_000);
    await client.close();
  });
});

/**
 * A receiver that answers `status` and then writes `chunkBytes` every 20 ms, up to `totalBytes`
 * (sent as Content-Length) or without end. It stops writing once the client closes, and counts
 * the bytes written before that.
 */
async function slowAnswer(options: { status: number; chunkBytes: number; totalBytes?: number }) {
  let written = 0;
  let closed = false;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const length = options.totalBytes;
      res.writeHead(options.status, length === undefined ? {} : { 'content-length': length });
      res.flushHeaders();
      const timer = setInterval(() => {
        if (res.destroyed || (length !== undefined && written >= length)) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        written += options.chunkBytes;
        res.write(Buffer.alloc(options.chunkBytes, 0x61));
      }, 20);
      res.on('close', () => {
        closed = true;
        clearInterval(timer);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    written: () => written,
    closed: () => closed,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
