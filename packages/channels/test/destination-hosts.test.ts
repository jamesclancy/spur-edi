import { createHash } from 'node:crypto';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { createServer as createTlsServer } from 'node:tls';
import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, isSpurError, type SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerAs2Channel } from '../src/as2/index.ts';
import {
  DESTINATION_REFUSED_MESSAGE,
  type DestinationPolicy,
  type DestinationResolver,
} from '../src/destination/index.ts';
import { toChannelError } from '../src/errors.ts';
import {
  basicFtpClientFactory,
  createFtpChannelAdapters,
  ftpInboundSettingsSchema,
  ftpsInboundSettingsSchema,
  registerFtpChannels,
  withFtpSession,
  withPasvLog,
} from '../src/ftp/index.ts';
import { registerHttpChannels } from '../src/http-channels.ts';
import { registerLocaldirChannel } from '../src/localdir/index.ts';
import {
  createImapInboundAdapter,
  createPop3InboundAdapter,
  createSmtpOutboundAdapter,
  imapInboundSettingsSchema,
  pop3InboundSettingsSchema,
  registerMailChannels,
  smtpOutboundSettingsSchema,
} from '../src/mail/index.ts';
import { type ChannelRegistry, createChannelRegistry } from '../src/registry.ts';
import { registerS3Channel } from '../src/s3/index.ts';
import {
  createSftpInboundAdapter,
  createSftpOutboundAdapter,
  registerSftpChannel,
} from '../src/sftp/index.ts';
import { testChannel } from '../src/test-connection.ts';
import type { ChannelCtx, OutgoingFile, Secrets } from '../src/types.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, TENANT } from './helpers.ts';
import { startPop3Stub } from './pop3-stub.ts';
import { startSmtpStub } from './smtp-stub.ts';
import { testCertificate } from './tls-cert.ts';

// WP-413 (CR-038 sections 3 and 4): every channel type with a free `host` connects only to
// addresses the destination policy allows, checked on the resolved address at connect time.

const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };
/** Loopback allowed through an operator network, so the local stubs can be reached. */
const LOOPBACK_ALLOWED: DestinationPolicy = { enforce: true, allowedNetworks: ['127.0.0.1/32'] };

const NAMES: Record<string, string[]> = {
  'internal.partner.test': ['10.0.0.5'],
  'loop.partner.test': ['127.0.0.1'],
  'mixed.partner.test': ['93.184.216.34', '10.0.0.5'],
  'mixed6.partner.test': ['2606:2800:220:1::1', 'fd00::5'],
  'mail.partner.test': ['127.0.0.1'],
  'ftps.partner.test': ['127.0.0.1'],
  localhost: ['127.0.0.1'],
};
const resolve: DestinationResolver = async (hostname) => {
  const addresses = NAMES[hostname];
  if (addresses === undefined) {
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }
  return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

const REFUSED = `CHANNEL_UNREACHABLE|${DESTINATION_REFUSED_MESSAGE}|{"failure":"destination"}`;
const PIN = `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '')}`;
const clock = new TestClock('2026-12-25T10:00:00.000Z');

async function failure(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    // As testChannel and the poll loop do for a client that throws a Node error.
    return toChannelError(error);
  }
  throw new Error('expected a failure');
}
const answer = (error: SpurError) =>
  `${error.code}|${error.message}|${JSON.stringify(error.details)}`;

function file(): OutgoingFile {
  const bytes = Buffer.from('UNA:+.? PAYLOAD');
  return {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
    filename: 'INVOIC_1.edi',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    open: async () => Readable.from([bytes]),
  };
}

function channel(type: string, direction: 'in' | 'out', settings: unknown): CompiledChannel {
  return {
    id: '0190a8f0-0000-7000-8000-0000000000c9',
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

function ctx(c: CompiledChannel, logger = captureLogger()): ChannelCtx {
  return {
    tenantId: TENANT,
    channel: c,
    runId: '0190a8f0-0000-7000-8000-0000000000f1',
    clock,
    logger,
    signal: new AbortController().signal,
  };
}

/** A TCP listener on loopback that counts the connections it accepts. */
async function countingListener(): Promise<{
  port: number;
  count: () => number;
  close(): Promise<void>;
}> {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    count: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

const unused = (): never => {
  throw new Error('not used by these tests');
};

/** Every channel type packages/channels provides, registered as the API does. */
function allChannels(policy: DestinationPolicy): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerHttpChannels(registry, { clock, destinations: policy, resolve });
  registerLocaldirChannel(registry);
  registerS3Channel(registry, { clientFactory: unused });
  registerSftpChannel(registry, { destinations: policy, resolve });
  registerFtpChannels(registry, { destinations: policy, resolve });
  registerAs2Channel(registry, { transport: unused as never, resolveObjectKey: unused });
  registerMailChannels(registry, {
    destinations: policy,
    resolve,
    sesIn: { inbox: { bucket: 'unused', region: 'unused', clientFactory: unused } },
  });
  return registry;
}

/** `type direction` of every registered adapter whose settings schema has a `host` field. */
function hostTypes(registry: ChannelRegistry): string[] {
  return registry.types().flatMap(({ type, directions }) =>
    directions
      .filter((d) => {
        const schema = registry.get(type, d).settings as unknown as { shape?: object };
        return schema.shape !== undefined && 'host' in schema.shape;
      })
      .map((d) => `${type} ${d}`),
  );
}

interface Sample {
  label: string;
  settings: Record<string, unknown>;
  secrets: Secrets;
}

const sftpBase = { username: 'spur', hostKeys: [PIN], connectTimeoutMs: 1_000 };
const ftpBase = { username: 'spur', timeoutMs: 1_000 };
const mailUser = { username: 'spur', password: 'pw' };

/**
 * Settings without `host` and `port` for each host-based type and direction. A new adapter
 * with a `host` field and no entry here fails the table below, so it cannot be left out.
 */
const SAMPLES: Record<string, readonly Sample[]> = {
  'sftp in': [
    { label: 'sftp', settings: { ...sftpBase, inboundPath: '/in' }, secrets: { password: 'pw' } },
  ],
  'sftp out': [
    { label: 'sftp', settings: { ...sftpBase, outboundPath: '/out' }, secrets: { password: 'pw' } },
  ],
  'ftp in': [
    { label: 'ftp', settings: { ...ftpBase, inboundPath: '/in' }, secrets: { password: 'pw' } },
  ],
  'ftp out': [
    { label: 'ftp', settings: { ...ftpBase, outboundPath: '/out' }, secrets: { password: 'pw' } },
  ],
  'ftps in': ['explicit', 'implicit'].map((tlsMode) => ({
    label: `ftps ${tlsMode}`,
    settings: { ...ftpBase, tlsMode, inboundPath: '/in' },
    secrets: { password: 'pw' },
  })),
  'ftps out': ['explicit', 'implicit'].map((tlsMode) => ({
    label: `ftps ${tlsMode}`,
    settings: { ...ftpBase, tlsMode, outboundPath: '/out' },
    secrets: { password: 'pw' },
  })),
  'smtp out': [
    {
      label: 'smtp',
      settings: { timeoutMs: 1_000, from: 'spur@sender.example', to: ['edi@partner.example'] },
      secrets: mailUser,
    },
  ],
  'imap in': [{ label: 'imap', settings: { timeoutMs: 1_000 }, secrets: mailUser }],
  'pop3 in': [{ label: 'pop3', settings: { timeoutMs: 1_000 }, secrets: mailUser }],
};

/** One host-based adapter with settings for a host and port, stored before any policy check. */
interface Case {
  name: string;
  type: string;
  direction: 'in' | 'out';
  registry: ChannelRegistry;
  stored(host: string, port: number): Record<string, unknown>;
  secrets: Secrets;
}

/** The table: one case per sample of every registered host-based type and direction. */
function cases(policy: DestinationPolicy): Case[] {
  const registry = allChannels(policy);
  // Parsing without the save-time check, as settings stored before the policy changed.
  const unchecked = allChannels(OFF);
  return hostTypes(registry).flatMap((key) => {
    const [type = '', direction] = key.split(' ') as [string, 'in' | 'out'];
    const samples = SAMPLES[key];
    if (samples === undefined) {
      throw new Error(`No sample settings for the host-based type ${key}: add one to SAMPLES`);
    }
    return samples.map((sample) => ({
      name: `${sample.label} ${direction}`,
      type,
      direction,
      registry,
      stored: (host: string, port: number) =>
        unchecked.parseSettings(type, direction, { ...sample.settings, host, port }),
      secrets: sample.secrets,
    }));
  });
}

/** Every operation of a case that opens a connection: poll, send and test. */
function attempts(c: Case, host: string, port: number): Promise<unknown>[] {
  const s = c.stored(host, port);
  if (c.direction === 'in') {
    const adapter = c.registry.get(c.type, 'in');
    const poll = async () => {
      const files = adapter.poll?.(ctx(channel(c.type, 'in', s)), s, c.secrets);
      if (files === undefined) throw new Error('no poll');
      for await (const _ of files) break;
    };
    return [poll(), adapter.test(s, c.secrets)];
  }
  const adapter = c.registry.get(c.type, 'out');
  return [
    adapter.send(ctx(channel(c.type, 'out', s)), file(), s, c.secrets),
    adapter.test(s, c.secrets),
  ];
}

describe('destination policy for host-based channels (WP-413)', () => {
  let listener: Awaited<ReturnType<typeof countingListener>>;
  beforeEach(async () => {
    listener = await countingListener();
  });
  afterEach(async () => {
    await listener.close();
  });

  it.each(cases(ON).map((c) => [c.name, c] as const))(
    'REQ-SEC-012 REQ-CH-005 %s refuses loopback, metadata and a name with a private address before connecting (AC1)',
    async (_name, c) => {
      const answers: string[] = [];
      for (const host of [
        '127.0.0.1',
        '169.254.169.254',
        'internal.partner.test',
        'loop.partner.test',
      ]) {
        for (const attempt of attempts(c, host, listener.port)) {
          answers.push(answer(await failure(attempt)));
        }
      }
      expect(new Set(answers)).toEqual(new Set([REFUSED]));
      expect(listener.count()).toBe(0);
    },
  );

  it.each(cases(ON).map((c) => [c.name, c] as const))(
    'REQ-SEC-012 %s refuses a name with one public and one private address (AC2)',
    async (_name, c) => {
      const answers: string[] = [];
      for (const host of ['mixed.partner.test', 'mixed6.partner.test']) {
        for (const attempt of attempts(c, host, listener.port)) {
          answers.push(answer(await failure(attempt)));
        }
      }
      expect(new Set(answers)).toEqual(new Set([REFUSED]));
    },
  );

  it('REQ-SEC-012 REQ-CON-008 a refusal through testChannel logs and answers neither the host nor the address (AC1, AC8)', async () => {
    const logger = captureLogger();
    const results: string[] = [];
    for (const c of cases(ON)) {
      for (const host of ['internal.partner.test', 'loop.partner.test', 'mixed.partner.test']) {
        const settings = c.stored(host, listener.port);
        const result = await testChannel(channel(c.type, c.direction, settings), {
          registry: c.registry,
          secrets: createStaticSecretStore({ [`channel/${c.type}`]: c.secrets }),
          clock,
          logger,
        });
        results.push(`${result.ok}|${result.errorCode}|${result.message}`);
      }
    }
    expect(new Set(results)).toEqual(
      new Set([`false|CHANNEL_UNREACHABLE|${DESTINATION_REFUSED_MESSAGE}`]),
    );
    const logged = JSON.stringify(logger.lines);
    for (const secret of ['partner.test', '10.0.0.5', '127.0.0.1', '93.184.216.34']) {
      expect(logged).not.toContain(secret);
    }
    expect(listener.count()).toBe(0);
  });

  it('CR-038 with the policy off, the same settings reach the listener as before (AC5)', async () => {
    const c = cases(OFF).find((x) => x.name === 'pop3 in') as Case;
    // Not refused: the policy is off, so the client connects (and then times out on the
    // silent listener).
    const error = await failure(
      c.registry.get('pop3', 'in').test(c.stored('127.0.0.1', listener.port), c.secrets),
    );
    expect(error.details).not.toEqual({ failure: 'destination' });
    expect(listener.count()).toBeGreaterThan(0);
  });
});

describe('save-time check of host (WP-413, CR-038 section 3)', () => {
  const literals = [
    '127.0.0.1',
    '10.1.2.3',
    '192.168.0.10',
    '169.254.169.254',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ];
  const types = Object.entries(SAMPLES).map(([key, [sample]]) => {
    const [type = '', direction] = key.split(' ') as [string, 'in' | 'out'];
    return [type, direction, sample?.settings ?? {}] as const;
  });
  const registryWith = allChannels;

  it.each(types)(
    'REQ-CH-013 %s %s refuses a literal private, loopback or link-local host as a field error on host (AC4)',
    (type, direction, rest) => {
      const registry = registryWith(ON);
      for (const host of literals) {
        let thrown: unknown;
        try {
          registry.parseSettings(type, direction, { ...rest, host });
        } catch (error) {
          thrown = error;
        }
        expect(isSpurError(thrown) && thrown.code).toBe('CONFIG_INVALID');
        const issues = JSON.stringify((thrown as SpurError).details);
        expect(issues).toContain('"host"');
        expect(issues).toContain('This address is not allowed as a channel destination');
        expect(issues).not.toContain(host);
      }
      // A host name saves: the connect-time check is the control.
      expect(
        registry.parseSettings(type, direction, { ...rest, host: 'internal.partner.test' }),
      ).toMatchObject({ host: 'internal.partner.test' });
      expect(
        registry.parseSettings(type, direction, { ...rest, host: '93.184.216.34' }),
      ).toMatchObject({ host: '93.184.216.34' });
    },
  );

  it.each(types)(
    'CR-038 %s %s saves a literal private host with the policy off (AC5)',
    (type, direction, rest) => {
      const registry = registryWith(OFF);
      for (const host of literals) {
        expect(registry.parseSettings(type, direction, { ...rest, host })).toMatchObject({ host });
      }
    },
  );

  it('REQ-SEC-012 REQ-CH-013 the table holds every registered type whose settings have a host field', () => {
    expect(hostTypes(allChannels(ON)).sort()).toEqual(Object.keys(SAMPLES).sort());
  });
});

/** A scripted FTP server (RFC 959, RFC 2428) whose passive answer names a chosen address. */
async function startFtpStub(options: {
  pasvAddress?: string;
  implicitTls?: boolean;
}): Promise<{ port: number; dataConnections: () => number; close(): Promise<void> }> {
  // The data listener: a LIST ends the data connection, whichever arrives first.
  let dataConnections = 0;
  let listed = false;
  const pending: Socket[] = [];
  const sockets = new Set<Socket>();
  const dataServer = createServer((socket) => {
    dataConnections++;
    sockets.add(socket);
    socket.on('error', () => {});
    if (listed) socket.end();
    else pending.push(socket);
  });
  await new Promise<void>((done) => dataServer.listen(0, '127.0.0.1', done));
  const data = {
    port: (dataServer.address() as AddressInfo).port,
    close: () => new Promise((done) => dataServer.close(done)),
  };
  const { cert, key } = testCertificate();
  const session = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const verb = (line.split(' ')[0] ?? '').toUpperCase();
        if (verb === 'USER') socket.write('331 password please\r\n');
        else if (verb === 'PASS') socket.write('230 logged in\r\n');
        else if (verb === 'FEAT') socket.write('211 End\r\n');
        else if (verb === 'EPSV') socket.write('502 not implemented\r\n');
        else if (verb === 'PASV') {
          const host = (options.pasvAddress ?? '127.0.0.1').replaceAll('.', ',');
          socket.write(
            `227 Entering Passive Mode (${host},${data.port >> 8},${data.port & 255})\r\n`,
          );
        } else if (verb === 'LIST') {
          listed = true;
          socket.write('150 listing\r\n');
          for (const d of pending.splice(0)) d.end();
          setTimeout(() => socket.write('226 done\r\n'), 20);
        } else socket.write('200 ok\r\n');
      }
    });
    socket.write('220 ready\r\n');
  };
  const server = options.implicitTls
    ? createTlsServer({ cert, key }, session)
    : createServer(session);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    dataConnections: () => dataConnections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await data.close();
      await new Promise((done) => (server as Server).close(done));
    },
  };
}

describe('FTP data connections (WP-413, CR-038 section 1)', () => {
  const stubs: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(stubs.splice(0).map((s) => s.close()));
  });

  const listWith = async (pasvAddress: string, host = 'loop.partner.test') => {
    const stub = await startFtpStub({ pasvAddress });
    stubs.push(stub);
    const { ftpInbound } = createFtpChannelAdapters({ destinations: LOOPBACK_ALLOWED, resolve });
    const s = ftpInboundSettingsSchema.parse({
      host,
      port: stub.port,
      username: 'spur',
      inboundPath: '/in',
      timeoutMs: 2_000,
    });
    const logger = captureLogger();
    const ctx = { channelId: 'ch-ftp', channelType: 'ftp', logger };
    return { stub, logger, run: () => ftpInbound.test(s, { password: 'pw' }, ctx) };
  };
  const ignored = (logger: ReturnType<typeof captureLogger>) =>
    logger.lines.filter((l) => l.message === 'ftp.pasv_address_ignored');

  // WP-716 (backlog #290, Q-914): a server behind NAT announces its private address in PASV.
  // The data connection goes to the checked control address; the announced one is ignored.
  it.each(['169.254.169.254', '10.0.0.5', '127.0.0.2'])(
    'REQ-SEC-012 WP-716 AC1 a PASV answer naming the private address %s is ignored and the data connection goes to the control address',
    async (address) => {
      const { stub, logger, run } = await listWith(address);
      await expect(run()).resolves.toMatchObject({ ok: true });
      expect(stub.dataConnections()).toBe(1);
      expect(ignored(logger)).toEqual([
        { level: 'info', message: 'ftp.pasv_address_ignored', data: { channelId: 'ch-ftp' } },
      ]);
      expect(JSON.stringify(logger.lines)).not.toContain(address);
    },
  );

  it('REQ-SEC-012 WP-716 AC1 two PASV transfers on one client log the ignored address once', async () => {
    const stub = await startFtpStub({ pasvAddress: '10.0.0.5' });
    stubs.push(stub);
    const logger = captureLogger();
    const deps = withPasvLog(
      { destinations: LOOPBACK_ALLOWED, resolve, clientFactory: basicFtpClientFactory },
      { channelId: 'ch-ftp', logger },
    );
    const s = ftpInboundSettingsSchema.parse({
      host: 'loop.partner.test',
      port: stub.port,
      username: 'spur',
      inboundPath: '/in',
      timeoutMs: 2_000,
    });
    await withFtpSession(s, { password: 'pw' }, deps, async (client) => {
      await client.list('/in');
      await client.list('/in');
    });
    expect(stub.dataConnections()).toBe(2);
    expect(ignored(logger)).toHaveLength(1);
  });

  it('REQ-SEC-012 WP-716 AC2 a control address that resolves to a private address is still refused', async () => {
    const { stub, run } = await listWith('127.0.0.1', 'internal.partner.test');
    expect(answer(await failure(run()))).toBe(REFUSED);
    expect(stub.dataConnections()).toBe(0);
  });

  it('REQ-SEC-012 a PASV answer naming the control address opens the data connection there (AC3)', async () => {
    const { stub, logger, run } = await listWith('127.0.0.1');
    await expect(run()).resolves.toMatchObject({ ok: true });
    expect(stub.dataConnections()).toBe(1);
    expect(ignored(logger)).toEqual([]);
  });

  it('REQ-SEC-012 a PASV answer naming another allowed address still connects only to the control address (AC3)', async () => {
    const { stub, run } = await listWith('93.184.216.34');
    await expect(run()).resolves.toMatchObject({ ok: true });
    expect(stub.dataConnections()).toBe(1);
  });
});

describe('certificate checks under an enforced policy (WP-413, REQ-CH-006)', () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  });
  const { cert } = testCertificate();

  // The test certificate names localhost and IP 127.0.0.1. Connecting to the checked address
  // 127.0.0.1 for a host named mail.partner.test must still verify mail.partner.test, so it fails;
  // verifying the address instead would wrongly pass.

  it('REQ-CH-006 ftps implicit TLS verifies the configured name, not the checked address (AC6)', async () => {
    const stub = await startFtpStub({ implicitTls: true });
    stops.push(() => stub.close());
    const { ftpsInbound } = createFtpChannelAdapters({ destinations: LOOPBACK_ALLOWED, resolve });
    const settings = (host: string) =>
      ftpsInboundSettingsSchema.parse({
        host,
        port: stub.port,
        username: 'spur',
        inboundPath: '/in',
        tlsMode: 'implicit',
        caCertificate: cert,
        timeoutMs: 2_000,
      });
    const wrong = await failure(
      ftpsInbound.test(settings('ftps.partner.test'), { password: 'pw' }),
    );
    expect(wrong).toMatchObject({ code: 'CHANNEL_AUTH', details: { failure: 'certificate' } });
    // The right name gets past TLS and login; the plain stub then refuses PBSZ-protected data.
    const right = await ftpsInbound
      .test(settings('localhost'), { password: 'pw' })
      .catch((error: SpurError) => error);
    expect(right).not.toMatchObject({ details: { failure: 'certificate' } });
    expect(right).not.toMatchObject({ details: { failure: 'destination' } });
  });

  it('REQ-CH-006 smtp verifies the configured name, not the checked address (AC6)', async () => {
    const stub = await startSmtpStub({ security: 'tls' });
    stops.push(() => stub.close());
    const smtp = createSmtpOutboundAdapter({ destinations: LOOPBACK_ALLOWED, resolve });
    const settings = (host: string) =>
      smtpOutboundSettingsSchema.parse({
        host,
        port: stub.port,
        caCertificate: cert,
        from: 'spur@sender.example',
        to: ['edi@partner.example'],
        timeoutMs: 2_000,
      });
    const secrets = { username: 'spur', password: 'pw' };
    const wrong = await failure(smtp.test(settings('mail.partner.test'), secrets));
    expect(wrong.code).toBe('CHANNEL_AUTH');
    await expect(smtp.test(settings('localhost'), secrets)).resolves.toMatchObject({ ok: true });
  });

  it('REQ-CH-006 pop3 verifies the configured name, not the checked address (AC6)', async () => {
    const stub = await startPop3Stub({ security: 'tls' });
    stops.push(() => stub.close());
    const pop3 = createPop3InboundAdapter({ destinations: LOOPBACK_ALLOWED, resolve });
    const settings = (host: string) =>
      pop3InboundSettingsSchema.parse({
        host,
        port: stub.port,
        caCertificate: cert,
        timeoutMs: 2_000,
      });
    const secrets = { username: 'spur', password: 'pw' };
    const wrong = await failure(pop3.test(settings('mail.partner.test'), secrets));
    expect(wrong).toMatchObject({ code: 'CHANNEL_AUTH', details: { failure: 'certificate' } });
    await expect(pop3.test(settings('localhost'), secrets)).resolves.toMatchObject({ ok: true });
  });

  it('REQ-CH-006 imap verifies the configured name, not the checked address (AC6)', async () => {
    const { key } = testCertificate();
    const sockets = new Set<Socket>();
    // Implicit TLS; greets, then refuses every login, so passing TLS shows as an auth failure.
    const server = createTlsServer({ cert, key }, (socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n');
      socket.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('latin1').split('\r\n').filter(Boolean)) {
          const [tag = '*', verb = ''] = line.split(' ');
          if (verb.toUpperCase() === 'CAPABILITY') {
            socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
          } else socket.write(`${tag} NO [AUTHENTICATIONFAILED] refused\r\n`);
        }
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    stops.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    });
    const port = (server.address() as AddressInfo).port;
    const imap = createImapInboundAdapter({ destinations: LOOPBACK_ALLOWED, resolve });
    const settings = (host: string) =>
      imapInboundSettingsSchema.parse({ host, port, caCertificate: cert, timeoutMs: 2_000 });
    const secrets = { username: 'spur', password: 'pw' };
    const wrong = await failure(imap.test(settings('mail.partner.test'), secrets));
    expect(wrong.code).toBe('CHANNEL_AUTH');
    expect(wrong.details).not.toEqual({ failure: 'auth' });
    const right = await failure(imap.test(settings('localhost'), secrets));
    expect(right).toMatchObject({ code: 'CHANNEL_AUTH', details: { failure: 'auth' } });
  });
});

describe('registration needs a policy (WP-413)', () => {
  it('REQ-SEC-012 every register and create function of a host-based type requires the policy (AC7)', () => {
    // Type test: compiled by `tsc` in `pnpm typecheck`, never called.
    const typeOnly = () => {
      const registry = createChannelRegistry(createChannelSettingsRegistry());
      // @ts-expect-error the destination policy is required
      registerSftpChannel(registry);
      // @ts-expect-error the destination policy is required
      registerSftpChannel(registry, { idleCloseMs: 10 });
      // @ts-expect-error the destination policy is required
      registerFtpChannels(registry);
      // @ts-expect-error the destination policy is required
      registerFtpChannels(registry, { clientFactory: undefined });
      // @ts-expect-error the destination policy is required
      createFtpChannelAdapters();
      // @ts-expect-error the destination policy is required
      registerMailChannels(registry);
      // @ts-expect-error the destination policy is required
      registerMailChannels(registry, { imap: {} });
      // @ts-expect-error the destination policy is required
      createSftpInboundAdapter();
      // @ts-expect-error the destination policy is required
      createSftpOutboundAdapter({});
      // @ts-expect-error the destination policy is required
      createSmtpOutboundAdapter();
      // @ts-expect-error the destination policy is required
      createImapInboundAdapter({});
      // @ts-expect-error the destination policy is required
      createPop3InboundAdapter();
    };
    expect(typeof typeOnly).toBe('function');
  });
});
