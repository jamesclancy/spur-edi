import { createHash } from 'node:crypto';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, isSpurError, type SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAs2InboundAdapter, createAs2OutboundAdapter } from '../src/as2/index.ts';
import {
  type ConnectTarget,
  checkAddress,
  connectEach,
  connectTargets,
  type DestinationPolicy,
  DestinationRefused,
  type DestinationResolver,
  destinationRefusalOf,
  logDestinationRefused,
} from '../src/destination/index.ts';
import { ChannelFailure, toChannelError } from '../src/errors.ts';
import { registerFtpChannels } from '../src/ftp/index.ts';
import { registerHttpChannels } from '../src/http-channels.ts';
import { createHttpOutAdapter } from '../src/http-out/adapter.ts';
import { httpOutSettingsSchema } from '../src/http-out/settings.ts';
import { registerMailChannels } from '../src/mail/index.ts';
import { type ChannelRegistry, createChannelRegistry } from '../src/registry.ts';
import { createS3InboundAdapter, createS3OutboundAdapter } from '../src/s3/adapter.ts';
import { registerSftpChannel } from '../src/sftp/index.ts';
import { testChannel } from '../src/test-connection.ts';
import type {
  AnyInboundAdapter,
  AnyOutboundAdapter,
  ChannelCtx,
  OutgoingFile,
  Secrets,
} from '../src/types.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, TENANT } from './helpers.ts';
import { HttpTwin } from './http-twin.ts';
import { testCertificate } from './tls-cert.ts';

// WP-414: the address list and its shared budget, and the structured lines written when the
// destination policy refuses a connection test or a token request.

const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };
const LOOPBACK: DestinationPolicy = {
  enforce: true,
  allowedNetworks: ['127.0.0.1/32', '::1/128'],
};
const CHANNEL_ID = '0190a8f0-0000-7000-8000-0000000000d4';
const CLIENT_SECRET = 'client-secret-value';
const SECRETS: Secrets = { clientId: 'client-1', clientSecret: CLIENT_SECRET };
const PRIVATE_REASON = (checkAddress(ON, '10.0.0.5') as { reason: string }).reason;
const clock = new TestClock('2026-12-25T10:00:00.000Z');

const NAMES: Record<string, string[]> = {
  'internal.partner.test': ['10.0.0.5'],
  'twin.partner.test': ['93.184.216.34', '2606:2800:220:1::1'],
  'mixed.partner.test': ['93.184.216.34', '10.0.0.5'],
  localhost: ['::1', '127.0.0.1'],
};
const resolve: DestinationResolver = async (hostname) => {
  const addresses = NAMES[hostname];
  if (addresses === undefined) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

const target = (host: string): ConnectTarget => ({ host, servername: 'twin.partner.test' });
const refused = () => toChannelError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));

describe('connectTargets and connectEach (WP-414)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('REQ-SEC-012 connectTargets gives every checked address in resolver order with the configured name', async () => {
    await expect(
      connectTargets({ destinations: ON, resolve }, 'twin.partner.test'),
    ).resolves.toEqual([target('93.184.216.34'), target('2606:2800:220:1::1')]);
    // Policy off: the configured host as it is, resolved by the client.
    await expect(
      connectTargets({ destinations: OFF, resolve }, 'twin.partner.test'),
    ).resolves.toEqual([{ host: 'twin.partner.test', servername: 'twin.partner.test' }]);
  });

  it('REQ-SEC-012 CR-038 connectTargets refuses a name with one allowed and one refused address (AC2)', async () => {
    const error = await connectTargets({ destinations: ON, resolve }, 'mixed.partner.test').catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
      details: { failure: 'destination' },
    });
  });

  it('REQ-SEC-012 connectEach tries the next target only after a connect failure (AC1, AC3)', async () => {
    const tried: string[] = [];
    const result = await connectEach(
      [target('2001:db8::1'), target('192.0.2.1')],
      1_000,
      async (t) => {
        tried.push(t.host);
        if (t.host === '2001:db8::1') throw refused();
        return t.host;
      },
    );
    expect(result).toBe('192.0.2.1');
    expect(tried).toEqual(['2001:db8::1', '192.0.2.1']);

    tried.length = 0;
    const auth = toChannelError(new ChannelFailure('auth'));
    const error = await connectEach(
      [target('192.0.2.1'), target('192.0.2.2')],
      1_000,
      async (t) => {
        tried.push(t.host);
        throw auth;
      },
    ).catch((e: unknown) => e);
    expect(error).toBe(auth);
    expect(tried).toEqual(['192.0.2.1']);
  });

  it('REQ-SEC-012 connectEach shares the connect timeout between attempts and starts none once it is spent (AC4)', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const budgets: number[] = [];
    const error = await connectEach(
      [target('192.0.2.1'), target('192.0.2.2'), target('192.0.2.3'), target('192.0.2.4')],
      1_000,
      async (_t, remainingMs) => {
        budgets.push(remainingMs);
        now += 600;
        throw refused();
      },
    ).catch((e: unknown) => e);
    expect(budgets).toEqual([1_000, 400]);
    expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE', details: { failure: 'connect' } });
  });

  it('REQ-SEC-012 connectEach tries no further address once the operation is stopped', async () => {
    const stop = new AbortController();
    const tried: string[] = [];
    const error = await connectEach(
      [target('192.0.2.1'), target('192.0.2.2')],
      1_000,
      async (t) => {
        tried.push(t.host);
        stop.abort();
        throw refused();
      },
      { signal: stop.signal },
    ).catch((e: unknown) => e);
    expect(tried).toEqual(['192.0.2.1']);
    expect(isSpurError(error)).toBe(true);
  });
});

function channel(type: string, direction: 'in' | 'out', settings: unknown): CompiledChannel {
  return {
    id: CHANNEL_ID,
    code: `${type}-${direction}`,
    name: type,
    direction,
    type,
    settings: settings as CompiledChannel['settings'],
    secretRef: `channel/${type}`,
    timezone: 'UTC',
    archive: false,
  };
}

function file(): OutgoingFile {
  const bytes = Buffer.from('UNA:+.? PAYLOAD');
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a4',
    filename: 'INVOIC_1.edi',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([bytes]),
  };
}

function registry(policy: DestinationPolicy): ChannelRegistry {
  const r = createChannelRegistry(createChannelSettingsRegistry());
  registerHttpChannels(r, { clock, destinations: policy, resolve, sleep: async () => {} });
  registerSftpChannel(r, { destinations: policy, resolve });
  registerFtpChannels(r, { destinations: policy, resolve });
  const unused = (): never => {
    throw new Error('not used');
  };
  registerMailChannels(r, {
    destinations: policy,
    resolve,
    sesIn: { inbox: { bucket: 'unused', region: 'unused', clientFactory: unused } },
  });
  return r;
}

const host = 'internal.partner.test';
const oauth = { kind: 'oauth2ClientCredentials', authUrl: `https://${host}/oauth/secret-path` };
/** One refused channel of each host-based type, as `type direction settings secrets`. */
const REFUSED: [string, 'in' | 'out', Record<string, unknown>, Secrets][] = [
  [
    'sftp',
    'in',
    { host, username: 'spur', hostKeys: [`SHA256:${'A'.repeat(43)}`], inboundPath: '/in' },
    { password: 'pw-secret' },
  ],
  ['ftp', 'out', { host, username: 'spur', outboundPath: '/out' }, { password: 'pw-secret' }],
  [
    'ftps',
    'in',
    { host, username: 'spur', inboundPath: '/in', tlsMode: 'explicit' },
    { password: 'pw-secret' },
  ],
  [
    'smtp',
    'out',
    { host, from: 'spur@sender.example', to: ['edi@partner.example'] },
    { username: 'spur', password: 'pw-secret' },
  ],
  ['imap', 'in', { host }, { username: 'spur', password: 'pw-secret' }],
  ['pop3', 'in', { host }, { username: 'spur', password: 'pw-secret' }],
  ['http-out', 'out', { url: `https://${host}/partner/secret-path` }, {}],
];

/** The host-based adapters of WP-716 deliverable 2, each direction it has a poll or send in. */
const HOST_CASES: [string, 'in' | 'out', Record<string, unknown>, Secrets][] = [
  ...REFUSED.filter(([type]) => type !== 'http-out'),
  [
    'sftp',
    'out',
    { host, username: 'spur', hostKeys: [`SHA256:${'A'.repeat(43)}`], outboundPath: '/out' },
    { password: 'pw-secret' },
  ],
  ['ftp', 'in', { host, username: 'spur', inboundPath: '/in' }, { password: 'pw-secret' }],
  [
    'ftps',
    'out',
    { host, username: 'spur', outboundPath: '/out', tlsMode: 'explicit' },
    { password: 'pw-secret' },
  ],
];

describe('refusal log lines (WP-414)', () => {
  const lines = (logger: ReturnType<typeof captureLogger>, message: string) =>
    logger.lines.filter((l) => l.message === message).map((l) => l.data);

  it.each(REFUSED.map((r) => [`${r[0]} ${r[1]}`, ...r] as const))(
    'REQ-CON-008 REQ-SEC-012 a testChannel probe of %s refused by the policy logs one channel.destination-refused line (AC6, AC7)',
    async (_name, type, direction, settings, secrets) => {
      const logger = captureLogger();
      const result = await testChannel(channel(type, direction, settings), {
        registry: registry(ON),
        secrets: createStaticSecretStore({ [`channel/${type}`]: secrets }),
        clock,
        logger,
      });
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
      expect(lines(logger, 'channel.destination-refused')).toEqual([
        { channelId: CHANNEL_ID, channelType: type, operation: 'test', reason: PRIVATE_REASON },
      ]);
      const written = JSON.stringify({ lines: logger.lines, result });
      for (const leak of [host, '10.0.0.5', 'secret-path', 'pw-secret']) {
        expect(written).not.toContain(leak);
      }
    },
  );

  it('REQ-CON-008 a testChannel token probe refused by the policy logs one line with operation token (AC6, AC7)', async () => {
    const logger = captureLogger();
    const settings = { url: 'https://partner.example/in', auth: oauth, testProbe: 'token' };
    const result = await testChannel(channel('http-out', 'out', settings), {
      registry: registry(ON),
      secrets: createStaticSecretStore({ 'channel/http-out': SECRETS }),
      clock,
      logger,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_UNREACHABLE' });
    expect(lines(logger, 'channel.destination-refused')).toEqual([
      {
        channelId: CHANNEL_ID,
        channelType: 'http-out',
        operation: 'token',
        reason: PRIVATE_REASON,
      },
    ]);
    const written = JSON.stringify({ lines: logger.lines, result });
    for (const leak of [host, '10.0.0.5', 'secret-path', CLIENT_SECRET, 'client-1']) {
      expect(written).not.toContain(leak);
    }
  });

  it('REQ-CON-008 a token request refused by the policy during send logs one line with operation token (AC6, AC7)', async () => {
    const logger = captureLogger();
    const adapter = createHttpOutAdapter({
      clock,
      destinations: ON,
      resolve,
      sleep: async () => {},
    });
    const s = httpOutSettingsSchema.parse({ url: 'https://partner.example/in', auth: oauth });
    const ctx: ChannelCtx = {
      tenantId: TENANT,
      channel: channel('http-out', 'out', s),
      runId: '0190a8f0-0000-7000-8000-0000000000f4',
      clock,
      logger,
      signal: new AbortController().signal,
    };
    const error = await adapter.send(ctx, file(), s, SECRETS).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
      details: { failure: 'destination' },
    });
    expect(lines(logger, 'channel.destination-refused')).toEqual([
      {
        channelId: CHANNEL_ID,
        channelType: 'http-out',
        operation: 'token',
        reason: PRIVATE_REASON,
      },
    ]);

    // The delivery itself refused: operation send, one line and no http-out line (WP-716 AC3).
    const delivery = httpOutSettingsSchema.parse({ url: `https://${host}/partner/secret-path` });
    await adapter.send(ctx, file(), delivery, {}).catch(() => undefined);
    expect(lines(logger, 'channel.destination-refused')).toHaveLength(2);
    expect(lines(logger, 'channel.destination-refused').at(-1)).toEqual({
      channelId: CHANNEL_ID,
      channelType: 'http-out',
      operation: 'send',
      reason: PRIVATE_REASON,
    });
    expect(lines(logger, 'http-out.destination-refused')).toEqual([]);
    const written = JSON.stringify({ lines: logger.lines, error: (error as SpurError).toJSON() });
    for (const leak of [host, '10.0.0.5', 'secret-path', CLIENT_SECRET, 'PAYLOAD']) {
      expect(written).not.toContain(leak);
    }
  });

  it('REQ-CON-008 a token request refused by the token endpoint logs http-out.token-refused with the channel and status only', async () => {
    const twin = await new HttpTwin().start();
    try {
      const logger = captureLogger();
      const wrong: Secrets = { clientId: 'client-1', clientSecret: 'not-the-secret-value' };
      const authUrl = `${twin.url}/token`;
      const settings = {
        url: `${twin.url}/partner`,
        auth: { kind: 'oauth2ClientCredentials', authUrl },
        testProbe: 'token',
      };
      const result = await testChannel(channel('http-out', 'out', settings), {
        registry: registry(OFF),
        secrets: createStaticSecretStore({ 'channel/http-out': wrong }),
        clock,
        logger,
      });
      expect(result).toMatchObject({ ok: false, errorCode: 'CHANNEL_AUTH' });
      const adapter = createHttpOutAdapter({ clock, destinations: OFF, sleep: async () => {} });
      const s = httpOutSettingsSchema.parse(settings);
      await adapter
        .send(
          {
            tenantId: TENANT,
            channel: channel('http-out', 'out', s),
            runId: '0190a8f0-0000-7000-8000-0000000000f5',
            clock,
            logger,
            signal: new AbortController().signal,
          },
          file(),
          s,
          wrong,
        )
        .catch(() => undefined);
      expect(lines(logger, 'http-out.token-refused')).toEqual([
        { channelId: CHANNEL_ID, status: 401 },
        { channelId: CHANNEL_ID, status: 401 },
      ]);
      expect(lines(logger, 'channel.destination-refused')).toEqual([]);
      const written = JSON.stringify(logger.lines);
      for (const leak of [twin.url, '/token', 'not-the-secret-value', 'invalid_client']) {
        expect(written).not.toContain(leak);
      }
    } finally {
      await twin.close();
    }
  });
});

// WP-716 AC3 (backlog #309): a refusal on the poll or send path of each adapter is one
// `channel.destination-refused` line with the channel and the path, through the shared helper.
describe('poll and send refusal log lines (WP-716)', () => {
  const lines = (logger: ReturnType<typeof captureLogger>) =>
    logger.lines.filter((l) => l.message === 'channel.destination-refused').map((l) => l.data);
  const ctxFor = (type: string, direction: 'in' | 'out', logger: ChannelCtx['logger']) => ({
    tenantId: TENANT,
    channel: channel(type, direction, {}),
    runId: '0190a8f0-0000-7000-8000-0000000000f6',
    clock,
    logger,
    signal: new AbortController().signal,
  });
  const drain = async (files: AsyncIterable<unknown> | Iterable<unknown>): Promise<void> => {
    for await (const _ of files) {
      // listing only
    }
  };
  const refuse = (): never => {
    throw new DestinationRefused(PRIVATE_REASON);
  };
  const OWN = 'spur-own-bucket';
  const s3Options = {
    clientFactory: () => {
      throw new Error('no client for a refused bucket');
    },
    deploymentBuckets: [OWN],
  };
  const s3 = { bucket: OWN, region: 'eu-west-1', prefix: 'in/', keyPrefix: 'out/' };
  const as2 = { connectorId: 'c-0123456789abcdef0', mdnExpected: true };

  /** `type direction adapter settings secrets` for each listed adapter (WP-716 deliverable 2). */
  const CASES: [string, 'in' | 'out', () => AnyInboundAdapter | AnyOutboundAdapter, unknown][] = [
    ...HOST_CASES.map(
      ([type, direction, settings, secrets]) =>
        [
          type,
          direction,
          () => registry(ON).get(type, direction),
          { s: registry(ON).parseSettings(type, direction, settings), secrets },
        ] as [string, 'in' | 'out', () => AnyInboundAdapter | AnyOutboundAdapter, unknown],
    ),
    ['s3', 'in', () => createS3InboundAdapter(s3Options), { s: s3, secrets: {} }],
    ['s3', 'out', () => createS3OutboundAdapter(s3Options), { s: s3, secrets: {} }],
    [
      'as2',
      'in',
      () =>
        createAs2InboundAdapter({
          inbox: { list: refuse, afterStore: refuse, check: refuse },
        }),
      { s: as2, secrets: {} },
    ],
    [
      'as2',
      'out',
      () =>
        createAs2OutboundAdapter({
          transport: { startSend: refuse, describeConnector: refuse },
          resolveObjectKey: refuse,
        }),
      { s: as2, secrets: {} },
    ],
  ];

  it.each(CASES.map((c) => [`${c[0]} ${c[1] === 'in' ? 'poll' : 'send'}`, ...c] as const))(
    'REQ-CON-008 REQ-SEC-012 WP-716 AC3 a refused %s logs one channel.destination-refused line',
    async (_name, type, direction, make, input) => {
      const { s, secrets } = input as { s: unknown; secrets: Secrets };
      const logger = captureLogger();
      const ctx = ctxFor(type, direction, logger);
      const adapter = make();
      const error = await (direction === 'in'
        ? drain((adapter as AnyInboundAdapter).poll?.(ctx, s, secrets) ?? [])
        : (adapter as AnyOutboundAdapter).send(ctx, file(), s, secrets)
      ).catch((e: unknown) => e);
      // s3 refuses the deployment's own buckets (Q-704); the others a private address.
      const reason = type === 's3' ? 'deployment-bucket' : PRIVATE_REASON;
      expect(destinationRefusalOf(error)?.reason).toBe(reason);
      expect(lines(logger)).toEqual([
        {
          channelId: CHANNEL_ID,
          channelType: type,
          operation: direction === 'in' ? 'poll' : 'send',
          reason,
        },
      ]);
      const written = JSON.stringify(logger.lines);
      for (const leak of [host, '10.0.0.5', 'pw-secret', 'PAYLOAD']) {
        expect(written).not.toContain(leak);
      }
    },
  );

  it('REQ-CON-008 WP-716 AC3 a refusal seen again by the caller is still one line', async () => {
    const logger = captureLogger();
    const ctx = ctxFor('s3', 'out', logger);
    const error = await createS3OutboundAdapter(s3Options)
      .send(ctx, file(), s3 as never, {})
      .catch((e: unknown) => e);
    // A caller that logs the same refusal again, as testChannel does, adds no line.
    logDestinationRefused(
      { channelId: CHANNEL_ID, channelType: 's3', logger },
      'send',
      toChannelError(error),
    );
    expect(lines(logger)).toHaveLength(1);
  });

  it('REQ-CON-008 WP-716 AC3 a refusal under a partial context still reaches the caller', async () => {
    // No channel and no logger: only what the s3 send itself reads before it connects.
    const partial = { signal: new AbortController().signal, clock } as unknown as ChannelCtx;
    const error = await createS3OutboundAdapter(s3Options)
      .send(partial, file(), s3 as never, {})
      .catch((e: unknown) => e);
    expect(destinationRefusalOf(error)?.reason).toBe('deployment-bucket');
  });

  it('REQ-CON-008 WP-716 AC3 a failure other than a refusal logs no refusal line', async () => {
    const logger = captureLogger();
    const ctx = ctxFor('as2', 'out', logger);
    const failing = createAs2OutboundAdapter({
      transport: { startSend: refuse, describeConnector: refuse },
      resolveObjectKey: async () => {
        throw new ChannelFailure('connect');
      },
    });
    await failing.send(ctx, file(), as2 as never, {}).catch(() => undefined);
    expect(lines(logger)).toEqual([]);
  });
});

describe('http-out and the address list (WP-414)', () => {
  it('REQ-SEC-012 REQ-CH-009 http-out reaches the second checked address through its checked connector (AC1)', async () => {
    const cert = testCertificate();
    const server: HttpsServer = createHttpsServer({ cert: cert.cert, key: cert.key }, (q, r) => {
      q.resume();
      q.on('end', () => r.end());
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const port = (server.address() as AddressInfo).port;
      const adapter = createHttpOutAdapter({
        clock,
        destinations: LOOPBACK,
        resolve,
        connect: { ca: cert.cert, timeout: 2_000 },
      });
      const s = httpOutSettingsSchema.parse({ url: `https://localhost:${port}/partner` });
      await expect(adapter.test(s, {})).resolves.toMatchObject({ ok: true });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('REQ-CON-004 REQ-CH-005 a mapped refusal keeps its reason code out of the error a caller sees', () => {
    const mapped = toChannelError(new DestinationRefused(PRIVATE_REASON));
    expect(mapped.toJSON()).toMatchObject({ details: { failure: 'destination' } });
    expect(JSON.stringify(mapped.toJSON())).not.toContain(PRIVATE_REASON);
    expect(destinationRefusalOf(mapped)?.reason).toBe(PRIVATE_REASON);
    expect(destinationRefusalOf(toChannelError(new ChannelFailure('connect')))).toBeUndefined();
  });
});
