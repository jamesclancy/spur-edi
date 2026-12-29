import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  TestClock,
} from '@spur/adapters-local';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hmacSignature, verifyHmac } from '../src/http-in/auth.ts';
import { createHttpInHandler, idempotentArtifactId } from '../src/http-in/handler.ts';
import { startLocalHttpInServer } from '../src/http-in/local-server.ts';
import type { ReceiveSink } from '../src/sink.ts';
import { createReferenceSink, createStaticSecretStore } from '../testing/index.ts';
import { bytes, captureLogger, TENANT } from './helpers.ts';

const API_CH = '0190a8f0-0000-7000-8000-0000000000d1';
const HMAC_CH = '0190a8f0-0000-7000-8000-0000000000d2';
const OUT_CH = '0190a8f0-0000-7000-8000-0000000000d3';
const MTLS_CH = '0190a8f0-0000-7000-8000-0000000000d4';
const API_KEY = 'api-key-super-secret-value-123';
const HMAC_KEY = 'hmac-key-super-secret-value-456';
const BODY = "UNA:+.? 'UNB+UNOC:3+SENDER+RECEIVER+261221:1000+1'";

const channel = (
  id: string,
  settings: Record<string, unknown>,
  extra: Partial<CompiledChannel> = {},
) =>
  ({
    id,
    code: `c-${id.slice(-2)}`,
    name: 'HTTP inbound',
    direction: 'in',
    type: 'http-in',
    settings: settings as CompiledChannel['settings'],
    secretRef: `channel/${id}`,
    timezone: 'UTC',
    archive: false,
    ...extra,
  }) satisfies CompiledChannel;

function config(channels: CompiledChannel[]): CompiledConfig {
  return {
    tenantId: TENANT,
    version: 0,
    checksum: 'x',
    builtAt: '2026-12-21T00:00:00.000Z',
    alertRules: [],
    webhooks: [],
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels,
  };
}

async function setup() {
  const clock = new TestClock('2026-12-21T10:00:00.000Z');
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const snapshots = new MemoryConfigSnapshots();
  await snapshots.publish(
    TENANT,
    config([
      channel(API_CH, {
        auth: 'apiKey',
        allowedContentTypes: ['application/edifact', 'text/plain'],
        maxBodyBytes: 1024,
      }),
      channel(HMAC_CH, { auth: 'hmac' }),
      channel(OUT_CH, { auth: 'apiKey' }, { direction: 'out' }),
      channel(MTLS_CH, { auth: 'apiKey', mtls: { allowedIdentities: ['CN=partner'] } }),
    ]),
  );
  const secrets = createStaticSecretStore({
    [`channel/${API_CH}`]: { apiKey: API_KEY },
    [`channel/${HMAC_CH}`]: { hmacKey: HMAC_KEY },
    [`channel/${MTLS_CH}`]: { apiKey: API_KEY },
  });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const logger = captureLogger();
  const deps = { config: snapshots, secrets, sink, tracking, blobs, clock, logger };
  return { clock, tracking, blobs, sink, logger, deps, handler: createHttpInHandler(deps) };
}

const url = (channelId: string, query = '') =>
  `http://spur.test/inbound/${TENANT}/${channelId}${query}`;

const apiRequest = (body: string | Uint8Array, headers: Record<string, string> = {}, id = API_CH) =>
  new Request(url(id), {
    method: 'POST',
    headers: { 'content-type': 'application/edifact', 'x-spur-api-key': API_KEY, ...headers },
    body,
  });

function signed(
  body: string,
  timestamp: number,
  key = HMAC_KEY,
  headers: Record<string, string> = {},
) {
  const ts = String(timestamp);
  return new Request(url(HMAC_CH), {
    method: 'POST',
    headers: {
      'x-spur-timestamp': ts,
      'x-spur-signature': hmacSignature(key, ts, bytes(body)),
      ...headers,
    },
    body,
  });
}

const nowSeconds = (clock: TestClock) => Math.floor(clock.now().getTime() / 1000);

function noLeaks(text: string): void {
  for (const secret of [API_KEY, HMAC_KEY, BODY, 'UNB+UNOC']) expect(text).not.toContain(secret);
}

describe('http-in handler', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    h = await setup();
  });

  it('REQ-CH-008 NFR-08 http-in replies 202 only after store (AC1)', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: ReceiveSink = {
      async receive(...args) {
        await gate;
        return h.sink.receive(...args);
      },
    };
    const handler = createHttpInHandler({ ...h.deps, sink: slow });
    let settled = false;
    const pending = handler(apiRequest(BODY)).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(h.sink.received).toHaveLength(0);
    release?.();
    const response = await pending;
    expect(response.status).toBe(202);
    const body = (await response.json()) as { artifactId: string };
    expect(body.artifactId).toBe(h.sink.received[0]?.artifactId);
    const artifact = await h.tracking.getArtifact(TENANT, body.artifactId);
    expect(artifact).toMatchObject({ channelId: API_CH, direction: 'in' });
  });

  it('REQ-CH-008 NFR-08 http-in replies 5xx and no 202 when the sink rejects (AC1)', async () => {
    h.sink.failNext = new Error(`disk full ${BODY}`);
    const response = await h.handler(apiRequest(BODY));
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).toContain('INTERNAL');
    expect(text).not.toContain('artifactId');
    noLeaks(text);
    noLeaks(JSON.stringify(h.logger.lines));
  });

  it('REQ-CH-008 REQ-SEC-006 API key: correct key 202, missing or wrong 401 without store (AC2, AC10)', async () => {
    expect((await h.handler(apiRequest(BODY))).status).toBe(202);
    const missing = apiRequest(BODY);
    missing.headers.delete('x-spur-api-key');
    for (const request of [
      missing,
      apiRequest(BODY, { 'x-spur-api-key': 'wrong' }),
      apiRequest(BODY, { 'x-spur-api-key': `${API_KEY}x` }),
    ]) {
      const response = await h.handler(request);
      expect(response.status).toBe(401);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        error: { code: 'CHANNEL_AUTH', message: expect.any(String) },
      });
      noLeaks(text);
    }
    expect(h.sink.received).toHaveLength(1);
    noLeaks(JSON.stringify(h.logger.lines));
  });

  it('REQ-CH-008 REQ-SEC-006 Q-052 HMAC: correct signature 202; tampered body, timestamp, key or headers 401 (AC3, AC10)', async () => {
    const ts = nowSeconds(h.clock);
    expect((await h.handler(signed(BODY, ts))).status).toBe(202);

    const tamperedBody = signed(BODY, ts);
    const changed = `${BODY.slice(0, -1)}X`;
    const bad = [
      new Request(tamperedBody.url, {
        method: 'POST',
        headers: tamperedBody.headers,
        body: changed,
      }),
      signed(BODY, ts, HMAC_KEY, { 'x-spur-timestamp': String(ts - 1) }),
      signed(BODY, ts, 'some-other-key'),
      signed(BODY, ts, HMAC_KEY, { 'x-spur-signature': 'sha256=zz' }),
    ];
    const noTs = signed(BODY, ts);
    noTs.headers.delete('x-spur-timestamp');
    const noSig = signed(BODY, ts);
    noSig.headers.delete('x-spur-signature');
    bad.push(noTs, noSig);
    for (const request of bad) {
      const response = await h.handler(request);
      expect(response.status).toBe(401);
      const text = await response.text();
      expect(JSON.parse(text).error.code).toBe('CHANNEL_AUTH');
      noLeaks(text);
    }
    expect(h.sink.received).toHaveLength(1);
    noLeaks(JSON.stringify(h.logger.lines));
  });

  it('REQ-SEC-006 Q-052 HMAC replay window: 299 s either side passes, 301 s fails, a replay after the window fails (AC3a)', async () => {
    const now = nowSeconds(h.clock);
    expect((await h.handler(signed(`${BODY}1`, now - 299))).status).toBe(202);
    expect((await h.handler(signed(`${BODY}2`, now + 299))).status).toBe(202);
    for (const ts of [now - 301, now + 301]) {
      const response = await h.handler(signed(`${BODY}3`, ts));
      expect(response.status).toBe(401);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'CHANNEL_AUTH',
      );
    }
    expect(h.sink.received).toHaveLength(2);

    const captured = signed(`${BODY}4`, now);
    const replay = () =>
      new Request(captured.url, { method: 'POST', headers: captured.headers, body: `${BODY}4` });
    expect((await h.handler(replay())).status).toBe(202);
    h.clock.advanceSeconds(301);
    expect((await h.handler(replay())).status).toBe(401);
    expect(h.sink.received).toHaveLength(3);
  });

  it('REQ-SEC-006 Q-052 HMAC window edge at exactly 300 seconds passes', () => {
    const body = bytes(BODY);
    const nowMs = Date.parse('2026-12-21T10:00:00.000Z');
    const at = (ts: number) =>
      verifyHmac(
        new Headers({
          'x-spur-timestamp': String(ts),
          'x-spur-signature': hmacSignature('k', String(ts), body),
        }),
        body,
        'k',
        nowMs,
      );
    const now = nowMs / 1000;
    expect(at(now - 300)).toBe('ok');
    expect(at(now + 300)).toBe('ok');
    expect(at(now - 301)).toBe('expired');
    expect(hmacSignature('k', '1', body)).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('REQ-CH-008 Idempotency-Key: same key and body gives the same id and stores once; different body 409 (AC4)', async () => {
    const key = { 'idempotency-key': 'order-4711' };
    const first = await h.handler(apiRequest(BODY, key));
    expect(first.status).toBe(202);
    const { artifactId } = (await first.json()) as { artifactId: string };
    expect(artifactId).toBe(idempotentArtifactId(API_CH, 'order-4711'));
    const again = await h.handler(apiRequest(BODY, key));
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({ artifactId });
    expect(h.sink.received).toHaveLength(1);

    const different = await h.handler(apiRequest(`${BODY}!`, key));
    expect(different.status).toBe(409);
    expect(((await different.json()) as { error: { code: string } }).error.code).toBe('CONFLICT');
    expect(h.sink.received).toHaveLength(1);
  });

  it('REQ-CH-008 Idempotency-Key: two concurrent requests with one key store once', async () => {
    const key = { 'idempotency-key': 'race-1' };
    const [a, b] = await Promise.all([
      h.handler(apiRequest(BODY, key)),
      h.handler(apiRequest(BODY, key)),
    ]);
    // The loser replies as a repeat once the winner's artifact exists, else 503 so it retries.
    expect([a.status, b.status]).toContain(202);
    for (const r of [a, b]) expect([202, 503]).toContain(r.status);
    expect(h.sink.received).toHaveLength(1);
    const retry = await h.handler(apiRequest(BODY, key));
    expect(await retry.json()).toEqual({ artifactId: h.sink.received[0]?.artifactId });
  });

  it('REQ-CH-008 idempotent artifact ids are UUIDv5 of channel and key', () => {
    const id = idempotentArtifactId(API_CH, 'k');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(idempotentArtifactId(API_CH.toUpperCase(), 'k')).toBe(id);
    expect(idempotentArtifactId(HMAC_CH, 'k')).not.toBe(id);
    expect(idempotentArtifactId(API_CH, 'k2')).not.toBe(id);
  });

  it('REQ-CH-008 a malformed Idempotency-Key gives 400', async () => {
    const response = await h.handler(apiRequest(BODY, { 'idempotency-key': 'k'.repeat(300) }));
    expect(response.status).toBe(400);
  });

  it('REQ-CH-008 REQ-CON-003 unknown tenant, unknown, outbound or malformed channel gives 404 (AC5)', async () => {
    const other = '0190a8f0-0000-7000-8000-0000000000ff';
    const paths = [
      `http://spur.test/inbound/${other}/${API_CH}`,
      `http://spur.test/inbound/${TENANT}/${other}`,
      url(OUT_CH),
      `http://spur.test/inbound/${TENANT}/not-a-uuid`,
      `http://spur.test/inbound/${TENANT}`,
      `http://spur.test/other/${TENANT}/${API_CH}`,
    ];
    for (const path of paths) {
      const response = await h.handler(
        new Request(path, { method: 'POST', headers: { 'x-spur-api-key': API_KEY }, body: BODY }),
      );
      expect(response.status, path).toBe(404);
    }
    expect(h.sink.received).toHaveLength(0);
  });

  it('REQ-CH-008 an inactive channel, absent from the snapshot, gives 404 (AC5)', async () => {
    await h.deps.config.publish(TENANT, config([channel(HMAC_CH, { auth: 'hmac' })]));
    expect((await h.handler(apiRequest(BODY))).status).toBe(404);
  });

  it('REQ-CH-008 NFR-06 a body over the maximum gives 413 (AC5)', async () => {
    const big = 'x'.repeat(1025);
    expect((await h.handler(apiRequest(big))).status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes('x'.repeat(600)));
        c.enqueue(bytes('x'.repeat(600)));
        c.close();
      },
    });
    const chunked = new Request(url(API_CH), {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-spur-api-key': API_KEY },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const response = await h.handler(chunked);
    expect(response.status).toBe(413);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'FILE_TOO_LARGE',
    );
    expect((await h.handler(apiRequest('x'.repeat(1024)))).status).toBe(202);
    expect(h.sink.received).toHaveLength(1);
  });

  it('NFR-06 WP-715 AC5 the file cap applies when it is below the channel maximum', async () => {
    const handler = createHttpInHandler({ ...h.deps, maxFileBytes: 100 });
    const over = await handler(apiRequest('x'.repeat(101)));
    expect(over.status).toBe(413);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe('FILE_TOO_LARGE');
    expect((await handler(apiRequest('x'.repeat(100)))).status).toBe(202);
    // Above the channel's maxBodyBytes (1024), the channel's limit stays the smaller one.
    const roomy = createHttpInHandler({ ...h.deps, maxFileBytes: 4096 });
    expect((await roomy(apiRequest('x'.repeat(1025)))).status).toBe(413);
    expect(h.sink.received).toHaveLength(1);
  });

  it('REQ-CH-008 a content type outside the allowed list gives 415', async () => {
    const response = await h.handler(apiRequest(BODY, { 'content-type': 'application/json' }));
    expect(response.status).toBe(415);
    expect(
      (await h.handler(apiRequest(BODY, { 'content-type': 'text/plain; charset=utf-8' }))).status,
    ).toBe(202);
  });

  it('REQ-CH-008 the file name comes from ?filename or Content-Disposition, else the artifact id', async () => {
    await h.handler(new Request(url(API_CH, '?filename=orders.edi'), apiRequest(BODY)));
    await h.handler(apiRequest(BODY, { 'content-disposition': 'attachment; filename="po 1.edi"' }));
    await h.handler(apiRequest(BODY, { 'content-disposition': 'attachment; filename="../etc"' }));
    const names = h.sink.received.map((r) => r.filename);
    expect(names.slice(0, 2)).toEqual(['orders.edi', 'po 1.edi']);
    expect(names[2]).toBe(h.sink.received[2]?.artifactId);
  });

  it('REQ-SEC-006 mTLS: the edge identity must be on the allowed list', async () => {
    expect((await h.handler(apiRequest(BODY, {}, MTLS_CH))).status).toBe(401);
    expect(
      (await h.handler(apiRequest(BODY, {}, MTLS_CH), { clientIdentity: 'CN=other' })).status,
    ).toBe(401);
    expect(
      (await h.handler(apiRequest(BODY, {}, MTLS_CH), { clientIdentity: 'CN=partner' })).status,
    ).toBe(202);
  });

  it('REQ-CH-008 a channel without its secret fails closed with 401', async () => {
    const handler = createHttpInHandler({ ...h.deps, secrets: createStaticSecretStore({}) });
    expect((await handler(apiRequest(BODY))).status).toBe(401);
    expect(h.sink.received).toHaveLength(0);
  });

  it('REQ-CH-008 methods other than POST give 405', async () => {
    const response = await h.handler(new Request(url(API_CH), { method: 'GET' }));
    expect(response.status).toBe(405);
  });

  it('REQ-CH-008 a config store failure gives 500 without detail', async () => {
    const handler = createHttpInHandler({
      ...h.deps,
      config: { current: async () => Promise.reject(new Error('db down')) },
    });
    const response = await handler(apiRequest(BODY));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('db down');
  });
});

describe('http-in over node:http (local server)', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  let server: Awaited<ReturnType<typeof startLocalHttpInServer>>;
  beforeEach(async () => {
    h = await setup();
    server = await startLocalHttpInServer(h.handler, {
      edge: (req) => ({ clientIdentity: String(req.headers['x-test-identity'] ?? '') }),
    });
  });
  afterEach(async () => {
    await server.close();
  });

  it('REQ-CH-008 REQ-API-010 POST /inbound/{tenant}/{channel} stores and replies 202 with the artifact id', async () => {
    const ts = String(nowSeconds(h.clock));
    const response = await fetch(`${server.url}/inbound/${TENANT}/${HMAC_CH}?filename=a.edi`, {
      method: 'POST',
      headers: {
        'x-spur-timestamp': ts,
        'x-spur-signature': hmacSignature(HMAC_KEY, ts, bytes(BODY)),
      },
      body: BODY,
    });
    expect(response.status).toBe(202);
    const { artifactId } = (await response.json()) as { artifactId: string };
    const record = h.sink.received[0];
    expect(record).toMatchObject({ artifactId, filename: 'a.edi' });
    const stored = await h.blobs.get(record?.blobKey ?? '');
    const chunks: Buffer[] = [];
    for await (const c of stored) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe(BODY);
  });

  it('REQ-SEC-006 the local server passes the edge identity through', async () => {
    const response = await fetch(`${server.url}/inbound/${TENANT}/${MTLS_CH}`, {
      method: 'POST',
      headers: { 'x-spur-api-key': API_KEY, 'x-test-identity': 'CN=partner' },
      body: BODY,
    });
    expect(response.status).toBe(202);
    const head = await fetch(`${server.url}/inbound/${TENANT}/${MTLS_CH}`, { method: 'GET' });
    expect(head.status).toBe(405);
  });
});
