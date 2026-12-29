import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  TestClock,
} from '@spur/adapters-local';
import { createChannelSettingsRegistry, isSpurError, type SpurError } from '@spur/domain';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerHttpChannels } from '../src/http-channels.ts';
import {
  createHttpOutAdapter,
  MAX_TOKEN_RESPONSE_BYTES,
  responseArtifactId,
} from '../src/http-out/adapter.ts';
import { readCapped } from '../src/http-out/body.ts';
import { httpOutSettingsSchema } from '../src/http-out/settings.ts';
import { TokenCache } from '../src/http-out/token-cache.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import type { ChannelCtx, OutgoingFile, Secrets } from '../src/types.ts';
import {
  createReferenceSink,
  createStaticSecretStore,
  describeOutboundChannel,
} from '../testing/index.ts';
import { captureLogger, TENANT } from './helpers.ts';
import { closedPortUrl, HttpTwin } from './http-twin.ts';

const OUT_CH = '0190a8f0-0000-7000-8000-0000000000e1';
const IN_CH = '0190a8f0-0000-7000-8000-0000000000e2';
const ARTIFACT = '0190a8f0-0000-7000-8000-0000000000a9';
const PAYLOAD = 'ISA*00*SECRETPAYLOAD~GS*IN~';
const PASSWORD = 'basic-password-value-789';
const BEARER = 'static-bearer-token-value-000';
/** The policy is off: these tests run against loopback twins (CR-038 "Compatibility"). */
const DESTINATIONS_OFF = { enforce: false, allowedNetworks: [] } as const;

const outChannel = (settings: Record<string, unknown>): CompiledChannel => ({
  id: OUT_CH,
  code: 'partner-out',
  name: 'Partner HTTP',
  direction: 'out',
  type: 'http-out',
  settings: settings as CompiledChannel['settings'],
  secretRef: 'channel/http-out',
  timezone: 'UTC',
  archive: false,
});

const inChannel: CompiledChannel = {
  ...outChannel({ auth: 'apiKey' }),
  id: IN_CH,
  code: 'acks-in',
  direction: 'in',
  type: 'http-in',
};

function file(text = PAYLOAD, filename = 'INVOIC_1.edi'): OutgoingFile {
  const bytes = Buffer.from(text);
  return {
    artifactId: ARTIFACT,
    filename,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([bytes]),
  };
}

async function setup() {
  const twin = await new HttpTwin().start();
  const clock = new TestClock('2026-12-21T10:00:00.000Z');
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const snapshots = new MemoryConfigSnapshots();
  const config: CompiledConfig = {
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
    channels: [inChannel],
  };
  await snapshots.publish(TENANT, config);
  const sleeps: number[] = [];
  const adapter = createHttpOutAdapter({
    clock,
    destinations: DESTINATIONS_OFF,
    sink,
    config: snapshots,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const logger = captureLogger();
  const settings = (extra: Record<string, unknown> = {}) =>
    httpOutSettingsSchema.parse({ url: `${twin.url}/partner`, ...extra });
  const send = (s: ReturnType<typeof settings>, secrets: Secrets = {}, f = file()) => {
    const ctx: ChannelCtx = {
      tenantId: TENANT,
      channel: outChannel(s),
      runId: '0190a8f0-0000-7000-8000-0000000000f0',
      clock,
      logger,
      signal: new AbortController().signal,
    };
    return adapter.send(ctx, f, s, secrets);
  };
  const failure = async (promise: Promise<unknown>): Promise<SpurError> => {
    try {
      await promise;
    } catch (error) {
      if (isSpurError(error)) return error;
      throw error;
    }
    throw new Error('expected a failure');
  };
  return { twin, clock, sink, tracking, blobs, adapter, logger, settings, send, failure, sleeps };
}

function noLeaks(text: string): void {
  for (const secret of [PASSWORD, BEARER, 'client-secret-value', 'tok-', 'SECRETPAYLOAD']) {
    expect(text).not.toContain(secret);
  }
}

describe('http-out adapter', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    h = await setup();
  });
  afterEach(async () => {
    await h.twin.close();
  });

  it('REQ-CH-009 posts the exact bytes with method, content type and file name', async () => {
    const receipt = await h.send(
      h.settings({
        method: 'PUT',
        contentType: 'application/edi-x12',
        headers: { 'X-Partner': 'p1' },
      }),
    );
    expect(receipt).toMatchObject({ remoteName: 'INVOIC_1.edi', bytes: PAYLOAD.length });
    const [seen] = h.twin.partnerRequests();
    expect(seen?.method).toBe('PUT');
    expect(seen?.headers['content-type']).toBe('application/edi-x12');
    expect(seen?.headers['x-partner']).toBe('p1');
    expect(seen?.body.toString()).toBe(PAYLOAD);
    expect(h.twin.files.get('INVOIC_1.edi')?.toString()).toBe(PAYLOAD);
  });

  it('REQ-CH-009 basic and bearer auth send the expected Authorization header (AC6, AC10)', async () => {
    h.twin.expectAuth = `Basic ${Buffer.from(`partner:${PASSWORD}`).toString('base64')}`;
    await h.send(h.settings({ auth: { kind: 'basic' } }), {
      username: 'partner',
      password: PASSWORD,
    });
    h.twin.expectAuth = `Bearer ${BEARER}`;
    await h.send(h.settings({ auth: { kind: 'bearer' } }), { token: BEARER });
    expect(h.twin.partnerRequests().map((r) => r.headers.authorization)).toEqual([
      `Basic ${Buffer.from(`partner:${PASSWORD}`).toString('base64')}`,
      `Bearer ${BEARER}`,
    ]);
    const refused = await h.failure(
      h.send(h.settings({ auth: { kind: 'bearer' } }), { token: 'nope' }),
    );
    expect(refused.code).toBe('CHANNEL_AUTH');
    noLeaks(JSON.stringify(refused) + refused.message + JSON.stringify(h.logger.lines));
  });

  it('REQ-CH-009 OAuth2 client credentials fetch a token once, reuse it until expiry, then refetch (AC6, AC10)', async () => {
    h.twin.acceptIssuedTokens = true;
    const s = h.settings({
      auth: {
        kind: 'oauth2ClientCredentials',
        authUrl: `${h.twin.url}/token`,
        scopes: ['edi.write', 'edi.read'],
      },
    });
    const secrets = { clientId: h.twin.client.id, clientSecret: h.twin.client.secret };
    await h.send(s, secrets);
    await h.send(s, secrets);
    expect(h.twin.tokensIssued).toBe(1);
    const tokenRequest = h.twin.seen.find((r) => r.path === '/token');
    expect(tokenRequest?.body.toString()).toBe(
      'grant_type=client_credentials&scope=edi.write+edi.read',
    );
    h.clock.advanceSeconds(3600 - 61);
    await h.send(s, secrets);
    expect(h.twin.tokensIssued).toBe(1);
    h.clock.advanceSeconds(2);
    await h.send(s, secrets);
    expect(h.twin.tokensIssued).toBe(2);
    expect(h.twin.partnerRequests().map((r) => r.headers.authorization)).toEqual([
      'Bearer tok-1-xxxxxxxxxxxxxxxx',
      'Bearer tok-1-xxxxxxxxxxxxxxxx',
      'Bearer tok-1-xxxxxxxxxxxxxxxx',
      'Bearer tok-2-xxxxxxxxxxxxxxxx',
    ]);
    noLeaks(JSON.stringify(h.logger.lines));
  });

  it('REQ-CH-009 a 401 with a cached token refetches the token once', async () => {
    h.twin.acceptIssuedTokens = true;
    const s = h.settings({
      auth: { kind: 'oauth2ClientCredentials', authUrl: `${h.twin.url}/token` },
    });
    const secrets = { clientId: h.twin.client.id, clientSecret: h.twin.client.secret };
    await h.send(s, secrets);
    h.twin.validTokens.clear();
    await h.send(s, secrets);
    expect(h.twin.tokensIssued).toBe(2);
    h.twin.validTokens.clear();
    h.twin.acceptIssuedTokens = false;
    h.twin.expectAuth = 'never';
    const error = await h.failure(h.send(s, secrets));
    expect(error.code).toBe('CHANNEL_AUTH');
    expect(h.twin.tokensIssued).toBe(3);
  });

  it('REQ-CH-009 refused client credentials at the token endpoint give CHANNEL_AUTH (AC10)', async () => {
    const s = h.settings({
      auth: { kind: 'oauth2ClientCredentials', authUrl: `${h.twin.url}/token` },
    });
    const error = await h.failure(
      h.send(s, { clientId: 'client-1', clientSecret: 'client-secret-value-wrong' }),
    );
    expect(error.code).toBe('CHANNEL_AUTH');
    noLeaks(JSON.stringify(error) + error.message);
  });

  it('REQ-CH-009 configured success codes succeed, including 202 only (AC7)', async () => {
    h.twin.replies = [{ status: 202 }];
    await h.send(h.settings({ successCodes: [202] }));
    h.twin.replies = [{ status: 200 }];
    const error = await h.failure(h.send(h.settings({ successCodes: [202] })));
    expect(error.code).toBe('CHANNEL_REJECTED');
    expect(error.details).toMatchObject({ status: 200 });
  });

  it('REQ-CH-009 401 gives CHANNEL_AUTH; 400 gives CHANNEL_REJECTED with a safe summary (AC7, AC10)', async () => {
    h.twin.replies = [{ status: 401 }];
    expect((await h.failure(h.send(h.settings()))).code).toBe('CHANNEL_AUTH');
    h.twin.replies = [{ status: 403 }];
    expect((await h.failure(h.send(h.settings()))).code).toBe('CHANNEL_AUTH');
    h.twin.replies = [
      { status: 400, body: `bad segment in ${PAYLOAD}`, headers: { 'content-type': 'text/plain' } },
    ];
    const rejected = await h.failure(h.send(h.settings()));
    expect(rejected.code).toBe('CHANNEL_REJECTED');
    expect(rejected.details).toEqual({
      status: 400,
      contentType: 'text/plain',
      responseBytes: 15 + PAYLOAD.length,
    });
    noLeaks(JSON.stringify(rejected) + rejected.message + JSON.stringify(h.logger.lines));
  });

  it('REQ-CH-009 REQ-CH-005 503 is retried maxRetries times, then CHANNEL_UNREACHABLE (AC7)', async () => {
    h.twin.replies = Array.from({ length: 5 }, () => ({ status: 503 }));
    const error = await h.failure(h.send(h.settings({ maxRetries: 2, retryDelaySeconds: 1.5 })));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(h.twin.partnerRequests()).toHaveLength(3);
    expect(h.sleeps).toEqual([1500, 1500]);
  });

  it('REQ-CH-009 a 429 then 200 succeeds within one send', async () => {
    h.twin.replies = [{ status: 429 }, { status: 200 }];
    await h.send(h.settings({ maxRetries: 1 }));
    expect(h.twin.partnerRequests()).toHaveLength(2);
    expect(h.twin.files.get('INVOIC_1.edi')?.toString()).toBe(PAYLOAD);
  });

  it('REQ-CH-009 REQ-CH-005 a response slower than timeoutSeconds gives CHANNEL_UNREACHABLE (AC7)', async () => {
    h.twin.replies = [{ status: 200, delayMs: 1500 }];
    const error = await h.failure(h.send(h.settings({ timeoutSeconds: 1, maxRetries: 0 })));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
  });

  it('REQ-CH-009 connection errors are retried, then CHANNEL_UNREACHABLE', async () => {
    const s = httpOutSettingsSchema.parse({ url: await closedPortUrl(), maxRetries: 2 });
    const error = await h.failure(h.send(s));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(h.sleeps).toHaveLength(2);
  });

  it('REQ-CH-009 storeResponse stores the response body through the sink and returns its id (AC8)', async () => {
    h.twin.replies = [{ status: 200, body: 'ACK 4711', headers: { 'content-type': 'text/plain' } }];
    const s = h.settings({ storeResponse: true, responseChannelId: IN_CH });
    const receipt = await h.send(s);
    expect(receipt.responseArtifactId).toBe(responseArtifactId(ARTIFACT));
    const [record] = h.sink.received;
    expect(record).toMatchObject({
      artifactId: receipt.responseArtifactId,
      channelId: IN_CH,
      filename: 'INVOIC_1.edi.response',
    });
    const chunks: Buffer[] = [];
    for await (const c of await h.blobs.get(record?.blobKey ?? '')) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('ACK 4711');
    // A repeat delivery keeps the first stored response.
    h.twin.replies = [{ status: 200, body: 'ACK 4711' }];
    expect((await h.send(s)).responseArtifactId).toBe(receipt.responseArtifactId);
    expect(h.sink.received).toHaveLength(1);
  });

  it('REQ-CH-009 storeResponse without a sink or with an outbound response channel is CONFIG_INVALID', async () => {
    const bare = createHttpOutAdapter({ clock: h.clock, destinations: DESTINATIONS_OFF });
    const s = h.settings({ storeResponse: true, responseChannelId: IN_CH });
    const ctx = {
      tenantId: TENANT,
      channel: outChannel(s),
      runId: 'r',
      clock: h.clock,
      logger: h.logger,
      signal: new AbortController().signal,
    };
    expect((await h.failure(bare.send(ctx, file(), s, {}))).code).toBe('CONFIG_INVALID');
    const wrong = h.settings({ storeResponse: true, responseChannelId: OUT_CH });
    expect((await h.failure(h.send(wrong))).code).toBe('CONFIG_INVALID');
  });

  it('REQ-CH-004 missing secrets for the auth kind are CONFIG_INVALID naming fields only', async () => {
    const error = await h.failure(
      h.send(h.settings({ auth: { kind: 'basic' } }), { username: 'u' }),
    );
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.details).toEqual({ auth: 'basic', missing: ['password'] });
  });

  it('REQ-CH-005 test probes with HEAD, OPTIONS or a token fetch', async () => {
    const secrets = { clientId: h.twin.client.id, clientSecret: h.twin.client.secret };
    expect(await h.adapter.test(h.settings(), {})).toMatchObject({ ok: true });
    expect(await h.adapter.test(h.settings({ testProbe: 'OPTIONS' }), {})).toMatchObject({
      ok: true,
    });
    const token = h.settings({
      testProbe: 'token',
      auth: { kind: 'oauth2ClientCredentials', authUrl: `${h.twin.url}/token` },
    });
    expect(await h.adapter.test(token, secrets)).toMatchObject({ ok: true });
    expect(h.twin.seen.map((r) => r.method)).toEqual(['HEAD', 'OPTIONS', 'POST']);
  });
});

describe('http-out token cap, token cache and retries (WP-405d)', () => {
  let h: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    h = await setup();
  });
  afterEach(async () => {
    await h.twin.close();
  });

  const oauth = () =>
    h.settings({
      maxRetries: 3,
      auth: { kind: 'oauth2ClientCredentials', authUrl: `${h.twin.url}/token` },
    });
  const clientSecrets = () => ({ clientId: h.twin.client.id, clientSecret: h.twin.client.secret });

  it('R-12 AC1 a token answer over 64 KiB fails with CHANNEL_REJECTED and is not read to the end', async () => {
    expect(MAX_TOKEN_RESPONSE_BYTES).toBe(64 * 1024);
    h.twin.tokenStreamChunkBytes = 16 * 1024;
    const error = await h.failure(h.send(oauth(), clientSecrets()));
    expect(error.code).toBe('CHANNEL_REJECTED');
    // The body never ends: the send returns only because the adapter stopped reading.
    await expect.poll(() => h.twin.tokenStreamClosed).toBe(true);
    expect(h.twin.partnerRequests()).toHaveLength(0);
    noLeaks(JSON.stringify(error) + error.message + JSON.stringify(h.logger.lines));
  });

  it('R-12 AC1 the capped reader pulls no more than the cap plus one chunk', async () => {
    const chunk = Buffer.alloc(1000, 0x61);
    let pulled = 0;
    const endless = new Readable({
      read() {
        pulled += chunk.length;
        this.push(chunk);
      },
      highWaterMark: 1,
    });
    await expect(readCapped(endless, 4500)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(endless.destroyed).toBe(true);
    // The cap plus one chunk, plus the one chunk the stream may buffer ahead.
    expect(pulled).toBeLessThanOrEqual(4500 + 2 * chunk.length);
    expect((await readCapped(Readable.from([chunk, chunk]), 2000)).length).toBe(2000);
  });

  it('R-12 REQ-CON-006 AC2 an expired token entry is gone after the next read', () => {
    const clock = new TestClock('2026-12-21T10:00:00.000Z');
    const cache = new TokenCache(clock);
    const at = (seconds: number) => clock.now().getTime() + seconds * 1000;
    cache.set('a', { token: 'tok-a', expiresAt: at(10) });
    cache.set('b', { token: 'tok-b', expiresAt: at(100) });
    expect(cache.get('a')).toBe('tok-a');
    clock.advanceSeconds(10);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.has('a')).toBe(false);
    expect(cache.size).toBe(1);
    // Reading another key also drops expired entries.
    cache.set('c', { token: 'tok-c', expiresAt: at(5) });
    clock.advanceSeconds(6);
    expect(cache.get('b')).toBe('tok-b');
    expect(cache.has('c')).toBe(false);
    // A write drops them too.
    clock.advanceSeconds(100);
    cache.set('d', { token: 'tok-d', expiresAt: at(50) });
    expect(cache.has('b')).toBe(false);
    expect(cache.size).toBe(1);
  });

  it('R-12 REQ-CON-006 AC2 the cache keeps 1,000 entries and drops the one that expires first', () => {
    const clock = new TestClock('2026-12-21T10:00:00.000Z');
    const cache = new TokenCache(clock);
    expect(TokenCache.MAX_ENTRIES).toBe(1000);
    const now = clock.now().getTime();
    // Key 500 expires first; the others expire later the higher their index.
    for (let i = 0; i < 1000; i += 1) {
      const seconds = i === 500 ? 30 : 1000 + i;
      cache.set(`k${i}`, { token: `tok-${i}`, expiresAt: now + seconds * 1000 });
    }
    expect(cache.size).toBe(1000);
    // Replacing an entry when full drops nothing.
    cache.set('k1', { token: 'tok-1b', expiresAt: now + 5000 * 1000 });
    expect(cache.size).toBe(1000);
    cache.set('k1000', { token: 'tok-1000', expiresAt: now + 9000 * 1000 });
    expect(cache.size).toBe(1000);
    expect(cache.has('k500')).toBe(false);
    expect(cache.get('k1000')).toBe('tok-1000');
    expect(cache.get('k1')).toBe('tok-1b');
    expect(cache.get('k0')).toBe('tok-0');
  });

  it('R-12 REQ-ENG-006 AC3 a reset after the remote read the whole body is sent once', async () => {
    h.twin.replies = Array.from({ length: 5 }, () => ({ status: 200, reset: true }));
    const error = await h.failure(h.send(h.settings({ maxRetries: 3 })));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(error.details).toMatchObject({ failure: 'reset' });
    expect(h.twin.partnerRequests()).toHaveLength(1);
    expect(h.twin.partnerRequests()[0]?.body.toString()).toBe(PAYLOAD);
    expect(h.sleeps).toEqual([]);
    expect(h.logger.lines).toContainEqual(
      expect.objectContaining({ message: 'http-out.attempt-failed' }),
    );
  });

  it('REQ-CH-009 AC4 a port with no listener is retried maxRetries times; a 503 is retried', async () => {
    const s = httpOutSettingsSchema.parse({ url: await closedPortUrl(), maxRetries: 3 });
    const error = await h.failure(h.send(s));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(h.sleeps).toHaveLength(3);
    h.sleeps.length = 0;
    h.twin.replies = [{ status: 503 }, { status: 200 }];
    await h.send(h.settings({ maxRetries: 3 }));
    expect(h.twin.partnerRequests()).toHaveLength(2);
    expect(h.sleeps).toHaveLength(1);
  });
});

describe('http-out settings', () => {
  it('REQ-CON-003 REQ-DB-006 rejects credentials in the URL, reserved headers and secret-named headers', () => {
    const base = { url: 'https://partner.test/in' };
    expect(httpOutSettingsSchema.parse(base)).toMatchObject({
      method: 'POST',
      maxRetries: 3,
      timeoutSeconds: 30,
      auth: { kind: 'none' },
    });
    expect(httpOutSettingsSchema.safeParse({ url: 'https://u:p@partner.test/' }).success).toBe(
      false,
    );
    expect(httpOutSettingsSchema.safeParse({ url: 'ftp://partner.test/' }).success).toBe(false);
    expect(
      httpOutSettingsSchema.safeParse({ ...base, headers: { Authorization: 'x' } }).success,
    ).toBe(false);
    expect(httpOutSettingsSchema.safeParse({ ...base, storeResponse: true }).success).toBe(false);
    expect(httpOutSettingsSchema.safeParse({ ...base, testProbe: 'token' }).success).toBe(false);
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerHttpChannels(registry, { clock: new TestClock(), destinations: DESTINATIONS_OFF });
    expect(() =>
      registry.parseSettings('http-out', 'out', { ...base, headers: { 'X-Api-Key': 'k' } }),
    ).toThrow();
    expect(registry.parseSettings('http-out', 'out', base)).toMatchObject({ url: base.url });
    expect(registry.parseSettings('http-in', 'in', { auth: 'hmac' })).toMatchObject({
      maxBodyBytes: 50 * 1024 * 1024,
    });
    expect(() => registry.parseSettings('http-in', 'in', { auth: 'basic' })).toThrow();
    expect(registry.types()).toEqual([
      { type: 'http-in', directions: ['in'] },
      { type: 'http-out', directions: ['out'] },
    ]);
  });

  it('REQ-CH-005 http-in test connection checks the secret for its auth kind', async () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerHttpChannels(registry, { clock: new TestClock(), destinations: DESTINATIONS_OFF });
    const deps = (values: Record<string, string>) => ({
      registry,
      secrets: createStaticSecretStore({ 'channel/http-out': values }),
      clock: new TestClock(),
    });
    expect(await testChannel(inChannel, deps({ apiKey: 'k' }))).toMatchObject({ ok: true });
    expect(await testChannel(inChannel, deps({ hmacKey: 'k' }))).toMatchObject({
      ok: false,
      errorCode: 'CHANNEL_AUTH',
    });
  });
});

let contractTwin: HttpTwin | undefined;
describeOutboundChannel('http-out', async () => {
  const twin = await new HttpTwin().start();
  contractTwin = twin;
  twin.expectAuth = `Bearer ${BEARER}`;
  const clock = new TestClock('2026-12-21T10:00:00.000Z');
  return {
    adapter: createHttpOutAdapter({ clock, sleep: async () => {}, destinations: DESTINATIONS_OFF }),
    settings: { url: `${twin.url}/partner`, auth: { kind: 'bearer' } },
    secrets: { token: BEARER },
    wrongSecrets: { token: 'wrong' },
    unreachableSettings: { url: await closedPortUrl(), auth: { kind: 'bearer' } },
    checksExisting: false,
    remote: {
      async put(name, bytes) {
        twin.files.set(name, Buffer.from(bytes));
      },
      async read(name) {
        const value = twin.files.get(name);
        return value === undefined ? undefined : new Uint8Array(value);
      },
      async names() {
        return [...twin.files.keys()];
      },
    },
    clock,
    close: async () => {
      await contractTwin?.close();
    },
  };
});
