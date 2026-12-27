import { createHash } from 'node:crypto';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, isSpurError, type SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { Agent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DestinationPolicy, DestinationResolver } from '../src/destination/index.ts';
import { registerHttpChannels } from '../src/http-channels.ts';
import { createHttpOutAdapter } from '../src/http-out/adapter.ts';
import { httpOutSettingsSchema, httpOutSettingsSchemaFor } from '../src/http-out/settings.ts';
import { createChannelRegistry } from '../src/registry.ts';
import { testChannel } from '../src/test-connection.ts';
import type { ChannelCtx, OutgoingFile, Secrets } from '../src/types.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, TENANT } from './helpers.ts';
import { HttpTwin } from './http-twin.ts';
import { testCertificate } from './tls-cert.ts';

const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };
const OUT_CH = '0190a8f0-0000-7000-8000-0000000000e1';
const ARTIFACT = '0190a8f0-0000-7000-8000-0000000000a9';
const SECRETS: Secrets = { clientId: 'client-1', clientSecret: 'client-secret-value' };

const resolve: DestinationResolver = async (hostname) => {
  const table: Record<string, string> = {
    'internal.partner.test': '10.0.0.5',
    'loop.partner.test': '127.0.0.1',
    localhost: '127.0.0.1',
  };
  const address = table[hostname];
  if (address === undefined) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return [{ address, family: 4 }];
};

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

function file(): OutgoingFile {
  const bytes = Buffer.from('ISA*00*PAYLOAD~');
  return {
    artifactId: ARTIFACT,
    filename: 'INVOIC_1.edi',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([bytes]),
  };
}

async function failure(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('http-out destination policy', () => {
  let twin: HttpTwin;
  let port: string;
  const clock = new TestClock('2026-12-24T10:00:00.000Z');
  let logger: ReturnType<typeof captureLogger>;

  beforeEach(async () => {
    twin = await new HttpTwin().start();
    port = new URL(twin.url).port;
    logger = captureLogger();
  });
  afterEach(async () => {
    await twin.close();
  });

  const ctx = (settings: Record<string, unknown>): ChannelCtx => ({
    tenantId: TENANT,
    channel: outChannel(settings),
    runId: '0190a8f0-0000-7000-8000-0000000000f0',
    clock,
    logger,
    signal: new AbortController().signal,
  });

  /** Settings as they might have been stored before the policy changed: base schema only. */
  const stored = (extra: Record<string, unknown>) => httpOutSettingsSchema.parse(extra);

  const refusedHosts = [
    '127.0.0.1',
    '169.254.169.254',
    'internal.partner.test',
    'loop.partner.test',
  ];

  it('CR-038 REQ-SEC-012 REQ-CH-005 send, token request and every probe give one code and message for each refused address (AC5)', async () => {
    const adapter = createHttpOutAdapter({
      clock,
      destinations: ON,
      resolve,
      sleep: async () => {},
    });
    const answers: string[] = [];
    for (const host of refusedHosts) {
      const url = `https://${host}:${port}/partner`;
      const authUrl = `https://${host}:${port}/token`;
      const oauth = { kind: 'oauth2ClientCredentials', authUrl };
      const plain = stored({ url, maxRetries: 2 });
      const withToken = stored({ url: 'https://partner.example/in', auth: oauth });
      const attempts: Promise<unknown>[] = [
        adapter.send(ctx(plain), file(), plain, {}),
        adapter.send(ctx(withToken), file(), withToken, SECRETS),
        adapter.test(stored({ url, testProbe: 'HEAD' }), {}),
        adapter.test(stored({ url, testProbe: 'OPTIONS' }), {}),
        adapter.test(stored({ url, testProbe: 'token', auth: oauth }), SECRETS),
      ];
      for (const attempt of attempts) {
        const error = await failure(attempt);
        answers.push(`${error.code}|${error.message}|${JSON.stringify(error.details)}`);
      }
    }
    expect(answers).toHaveLength(refusedHosts.length * 5);
    expect(new Set(answers)).toEqual(
      new Set([
        'CHANNEL_UNREACHABLE|The remote host is not an allowed destination|{"failure":"destination"}',
      ]),
    );
    expect(twin.seen).toEqual([]);
  });

  it('CR-038 REQ-SEC-012 REQ-CH-005 testChannel answers alike for loopback, private and metadata addresses (AC5)', async () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerHttpChannels(registry, { clock, destinations: ON, resolve });
    const results = [];
    for (const url of [
      `https://loop.partner.test:${port}/partner`,
      `https://internal.partner.test:${port}/partner`,
    ]) {
      results.push(
        await testChannel(outChannel({ url }), {
          registry,
          secrets: createStaticSecretStore({ 'channel/http-out': {} }),
          clock,
        }),
      );
    }
    expect(results.map((r) => [r.ok, r.errorCode, r.message])).toEqual([
      [false, 'CHANNEL_UNREACHABLE', 'The remote host is not an allowed destination'],
      [false, 'CHANNEL_UNREACHABLE', 'The remote host is not an allowed destination'],
    ]);
    expect(twin.seen).toEqual([]);
  });

  it('CR-038 REQ-SEC-012 a caller cannot hand the adapter a dispatcher or connector options that skip the check', () => {
    // @ts-expect-error no dispatcher dep: the adapter's own Agent checks every connection.
    createHttpOutAdapter({ clock, destinations: ON, dispatcher: new Agent() });
    // @ts-expect-error connector options cannot carry a lookup.
    createHttpOutAdapter({ clock, destinations: ON, connect: { lookup: () => {} } });
    // @ts-expect-error connector options cannot route to a socket path.
    createHttpOutAdapter({ clock, destinations: ON, connect: { socketPath: '/tmp/x.sock' } });
  });

  it('CR-038 REQ-CON-004 REQ-CON-008 a refusal never writes the host, address or URL (AC9, WP-716 AC3)', async () => {
    const adapter = createHttpOutAdapter({
      clock,
      destinations: ON,
      resolve,
      sleep: async () => {},
    });
    const errors: SpurError[] = [];
    for (const host of refusedHosts) {
      const s = stored({ url: `https://${host}:${port}/partner/secret-path` });
      errors.push(await failure(adapter.send(ctx(s), file(), s, {})));
      errors.push(await failure(adapter.test(s, {})));
    }
    const written = JSON.stringify({ lines: logger.lines, errors: errors.map((e) => e.toJSON()) });
    for (const leak of [...refusedHosts, port, 'secret-path', 'partner.test', '10.0.0.5']) {
      expect(written).not.toContain(leak);
    }
    // WP-716 AC3: one shared line per refused send, and no extra http-out line.
    expect(logger.lines.filter((l) => l.message === 'http-out.destination-refused')).toEqual([]);
    const refusals = logger.lines.filter((l) => l.message === 'channel.destination-refused');
    expect(refusals).toHaveLength(refusedHosts.length);
    expect(refusals[0]?.data).toEqual({
      channelId: OUT_CH,
      channelType: 'http-out',
      operation: 'send',
      reason: 'loopback',
    });
  });

  it('CR-038 REQ-CH-009 a 302 to a loopback URL is not followed and is CHANNEL_REJECTED (AC6)', async () => {
    const adapter = createHttpOutAdapter({ clock, destinations: OFF });
    const location = `${twin.url}/elsewhere`;
    twin.replies = [{ status: 302, headers: { location } }];
    const s = stored({ url: `${twin.url}/partner` });
    const error = await failure(adapter.send(ctx(s), file(), s, {}));
    expect(error.code).toBe('CHANNEL_REJECTED');
    expect(twin.seen.map((r) => r.path)).toEqual(['/partner']);

    twin.replies = [{ status: 302, headers: { location } }];
    const accepting = stored({ url: `${twin.url}/partner`, successCodes: [200, 302] });
    await adapter.send(ctx(accepting), file(), accepting, {});
    expect(twin.seen.map((r) => r.path)).toEqual(['/partner', '/partner']);
  });

  it('CR-038 REQ-CH-009 REQ-SEC-004 enforced settings refuse http:// url and authUrl with a field error (AC7)', () => {
    const schema = httpOutSettingsSchemaFor(ON);
    const paths = (input: unknown) => {
      const result = schema.safeParse(input);
      return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
    };
    expect(paths({ url: 'http://partner.example/in' })).toEqual(['url']);
    expect(
      paths({
        url: 'https://partner.example/in',
        auth: { kind: 'oauth2ClientCredentials', authUrl: 'http://idp.example/token' },
      }),
    ).toEqual(['auth.authUrl']);
    expect(paths({ url: 'https://10.0.0.1/in' })).toEqual(['url']);
    expect(paths({ url: 'https://[::ffff:127.0.0.1]/in' })).toEqual(['url']);
    expect(
      paths({
        url: 'https://partner.example/in',
        auth: { kind: 'oauth2ClientCredentials', authUrl: 'https://169.254.169.254/token' },
      }),
    ).toEqual(['auth.authUrl']);
    expect(paths({ url: 'https://partner.example/in' })).toEqual([]);
    expect(paths({ url: 'https://8.8.8.8/in' })).toEqual([]);
    // Policy off: http:// and private literals are accepted, as today.
    const off = httpOutSettingsSchemaFor(OFF);
    expect(off.safeParse({ url: 'http://127.0.0.1:8080/in' }).success).toBe(true);
    // An allowed network admits the literal; https is still required.
    const allowed = httpOutSettingsSchemaFor({ enforce: true, allowedNetworks: ['10.0.0.0/8'] });
    expect(allowed.safeParse({ url: 'https://10.0.0.1/in' }).success).toBe(true);
    expect(allowed.safeParse({ url: 'http://10.0.0.1/in' }).success).toBe(false);
  });

  it('CR-038 REQ-CH-009 the registry parses http-out settings with the policy (AC7)', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    registerHttpChannels(registry, { clock, destinations: ON });
    expect(() =>
      registry.parseSettings('http-out', 'out', { url: 'http://partner.example/' }),
    ).toThrow();
    expect(
      registry.parseSettings('http-out', 'out', { url: 'https://partner.example/' }),
    ).toMatchObject({ url: 'https://partner.example/' });
  });

  it('CR-038 REQ-CH-009 REQ-SEC-004 a send or test with stored http:// settings is CONFIG_INVALID and opens no connection (AC7)', async () => {
    const adapter = createHttpOutAdapter({ clock, destinations: ON, sleep: async () => {} });
    const plain = stored({ url: `${twin.url}/partner` });
    const sendError = await failure(adapter.send(ctx(plain), file(), plain, {}));
    expect(sendError.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(sendError.toJSON())).not.toContain(port);
    expect((await failure(adapter.test(plain, {}))).code).toBe('CONFIG_INVALID');
    const token = stored({
      url: 'https://partner.example/in',
      auth: { kind: 'oauth2ClientCredentials', authUrl: `${twin.url}/token` },
    });
    expect((await failure(adapter.send(ctx(token), file(), token, SECRETS))).code).toBe(
      'CONFIG_INVALID',
    );
    expect(twin.seen).toEqual([]);
  });

  it('CR-038 REQ-SEC-012 an address in an allowed network passes the policy and is delivered at connect time', async () => {
    const cert = testCertificate();
    let connections = 0;
    const paths: string[] = [];
    const server: HttpsServer = createHttpsServer({ cert: cert.cert, key: cert.key }, (q, r) => {
      paths.push(q.url ?? '');
      q.resume();
      q.on('end', () => r.end());
    });
    server.on('connection', () => {
      connections += 1;
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const tlsPort = (server.address() as AddressInfo).port;
    try {
      const s = stored({ url: `https://localhost:${tlsPort}/partner`, maxRetries: 0 });
      // Trusted CA and an allowed network: the delivery reaches the remote.
      const allowed = createHttpOutAdapter({
        clock,
        destinations: { enforce: true, allowedNetworks: ['127.0.0.0/8'] },
        resolve,
        connect: { ca: cert.cert },
      });
      await allowed.send(ctx(s), file(), s, {});
      expect(paths).toEqual(['/partner']);
      // The same trusted CA without the allowed network: refused before any socket.
      const before = connections;
      const refused = createHttpOutAdapter({
        clock,
        destinations: ON,
        resolve,
        connect: { ca: cert.cert },
      });
      expect((await failure(refused.send(ctx(s), file(), s, {}))).details).toEqual({
        failure: 'destination',
      });
      expect(connections).toBe(before);
      // An allowed network with an untrusted certificate: the failure is TLS, not the policy.
      const untrusted = createHttpOutAdapter({
        clock,
        destinations: { enforce: true, allowedNetworks: ['127.0.0.0/8'] },
        resolve,
      });
      const error = await failure(untrusted.test(s, {}));
      expect(error.details).not.toEqual({ failure: 'destination' });
      expect(connections).toBe(before + 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it('CR-038 REQ-CH-009 the enforced schema returns field errors for a malformed url or authUrl', () => {
    const schema = httpOutSettingsSchemaFor(ON);
    const paths = (input: unknown) => {
      const result = schema.safeParse(input);
      return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
    };
    expect(paths({ url: 'not a url' })).toEqual(['url']);
    expect(httpOutSettingsSchema.safeParse({ url: 'not a url' }).success).toBe(false);
    expect(paths({ url: 'nope', maxRetries: -1 }).sort()).toEqual(['maxRetries', 'url']);
    expect(paths({ url: 'ftp://partner.example/' })).toEqual(['url']);
    expect(
      paths({
        url: 'https://partner.example/in',
        auth: { kind: 'oauth2ClientCredentials', authUrl: 'nope' },
      }),
    ).toEqual(['auth.authUrl']);
  });

  it('CR-038 REQ-SEC-012 registerHttpChannels without a destination policy does not type-check (AC10)', () => {
    const registry = createChannelRegistry(createChannelSettingsRegistry());
    // @ts-expect-error destinations is required (CR-038): a registry without a policy is a type error.
    expect(() => registerHttpChannels(registry, { clock })).toThrow();
    // @ts-expect-error the adapter needs a policy too.
    expect(() => createHttpOutAdapter({ clock })).toThrow();
  });

  it('CR-038 REQ-SEC-012 a malformed allowed network fails when the adapter is built, not at connect (AC3)', () => {
    expect(() =>
      createHttpOutAdapter({
        clock,
        destinations: { enforce: true, allowedNetworks: ['10.0.0.0'] },
      }),
    ).toThrow(/destination policy/i);
  });
});
