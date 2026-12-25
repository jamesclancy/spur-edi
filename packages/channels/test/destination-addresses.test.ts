import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { createServer as createTlsServer } from 'node:tls';
import { TestClock } from '@spur/adapters-local';
import { isSpurError, type SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import ssh2 from 'ssh2';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  DESTINATION_REFUSED_MESSAGE,
  type DestinationPolicy,
  type DestinationResolver,
} from '../src/destination/index.ts';
import { toChannelError } from '../src/errors.ts';
import {
  createFtpChannelAdapters,
  ftpInboundSettingsSchema,
  ftpsInboundSettingsSchema,
} from '../src/ftp/index.ts';
import { connectImap } from '../src/imap/client.ts';
import {
  createImapInboundAdapter,
  createPop3InboundAdapter,
  createSmtpOutboundAdapter,
  imapInboundSettingsSchema,
  pop3InboundSettingsSchema,
  smtpOutboundSettingsSchema,
} from '../src/mail/index.ts';
import { connectPop3 } from '../src/pop3/client.ts';
import {
  createSftpInboundAdapter,
  hostKeyFingerprint,
  sftpInboundSettingsSchema,
} from '../src/sftp/index.ts';
import { smtpTransport } from '../src/smtp/adapter.ts';
import type { ChannelCtx, OutgoingFile } from '../src/types.ts';
import { startFtpTlsStub } from './ftp-tls-stub.ts';
import { startPop3Stub } from './pop3-stub.ts';
import { startSmtpStub } from './smtp-stub.ts';
import { ed25519KeyPair } from './ssh-keys.ts';
import { certificateFor, testCertificate } from './tls-cert.ts';

// WP-414: under an enforced destination policy each client tries every checked address of a
// name in resolver order, moving on only after a connect-phase failure, within its connect
// timeout. `localhost` is the configured name throughout: the test certificate names it, and
// the injected resolver decides which addresses it has and in which order.

/** Both loopback addresses allowed through operator networks, so the local twins are reached. */
const LOOPBACK: DestinationPolicy = {
  enforce: true,
  allowedNetworks: ['127.0.0.1/32', '::1/128'],
};
const V4 = '127.0.0.1';
const V6 = '::1';
const PASSWORD = 'twin-secret-password';
const WRONG = 'wrong-secret-password';

let order: string[] = [V6, V4];
const resolve: DestinationResolver = async (hostname) => {
  if (hostname !== 'localhost' && hostname !== 'partner.test') {
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  }
  return order.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

async function failure(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    return toChannelError(error);
  }
  throw new Error('expected a failure');
}

interface Twin {
  port: number;
  /** Connections the twin accepted, where it counts them. */
  connections?: () => number;
  close(): Promise<void>;
}

const sockets = new Set<Socket>();
const track = (socket: Socket) => {
  sockets.add(socket);
  socket.on('error', () => {});
  socket.on('close', () => sockets.delete(socket));
};
const closeServer = (server: Server) =>
  new Promise<void>((done) => {
    server.close(() => done());
  });

/** A listener on `host`, by default one that accepts and never answers, counting connections. */
async function listener(
  host: string,
  port = 0,
): Promise<{ port: number; count: () => number; close(): Promise<void> }> {
  let count = 0;
  const server = createServer((socket) => {
    count++;
    track(socket);
    socket.resume();
  });
  await new Promise<void>((done) => server.listen({ port, host }, done));
  return {
    port: (server.address() as AddressInfo).port,
    count: () => count,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    },
  };
}

/** A port with no listener on either loopback address. */
async function closedPort(): Promise<number> {
  const probe = await listener(V4);
  await probe.close();
  return probe.port;
}

// sftp: an in-process ssh2 server with a pinned host key and one listed folder.
const { Server: SshServer, utils } = ssh2;
const hostKey = ed25519KeyPair();
const parsedHost = utils.parseKey(hostKey.public);
if (parsedHost instanceof Error) throw parsedHost;
const HOST_FINGERPRINT = hostKeyFingerprint(parsedHost.getPublicSSH());

async function startSshTwin(): Promise<Twin> {
  let connections = 0;
  const { STATUS_CODE } = utils.sftp;
  const server = new SshServer({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.password === PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          sftp.on('OPENDIR', (id) => sftp.handle(id, Buffer.from('dir')));
          sftp.on('READDIR', (id) => sftp.status(id, STATUS_CODE.EOF));
          sftp.on('CLOSE', (id) => sftp.status(id, STATUS_CODE.OK));
        });
      });
    });
  });
  const net = (server as unknown as { _srv: Server })._srv;
  net.on('connection', (socket: Socket) => {
    connections++;
    track(socket);
  });
  await new Promise<void>((done) => server.listen(0, V4, done));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

// imap: implicit TLS, LOGIN, SELECT and LOGOUT (RFC 9051), enough for the connection test.
async function startImapTwin(): Promise<Twin> {
  const { cert, key } = testCertificate();
  let connections = 0;
  const server = createTlsServer({ cert, key }, (socket) => {
    track(socket);
    const send = (text: string) => socket.write(`${text}\r\n`);
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag = '*', verb = '', ...args] = line.split(' ');
        const command = verb.toUpperCase();
        if (command === 'CAPABILITY') send(`* CAPABILITY IMAP4rev1\r\n${tag} OK done`);
        else if (command === 'LOGIN') {
          const pass = (args[1] ?? '').replace(/^"|"$/g, '');
          send(
            pass === PASSWORD
              ? `${tag} OK [CAPABILITY IMAP4rev1] logged in`
              : `${tag} NO [AUTHENTICATIONFAILED] refused`,
          );
        } else if (command === 'SELECT' || command === 'EXAMINE') {
          send('* 0 EXISTS');
          send('* FLAGS (\\Seen \\Deleted)');
          send('* OK [UIDVALIDITY 7] ok');
          send('* OK [UIDNEXT 1] ok');
          send(`${tag} OK [READ-WRITE] selected`);
        } else if (command === 'LOGOUT') {
          send(`* BYE bye\r\n${tag} OK done`);
          socket.end();
        } else send(`${tag} OK done`);
      }
    });
    send('* OK [CAPABILITY IMAP4rev1] ready');
  });
  server.on('connection', () => {
    connections++;
  });
  await new Promise<void>((done) => server.listen(0, V4, done));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    },
  };
}

interface ProbeOptions {
  password?: string;
  /** The channel's connect timeout; default 2 s. Mail and FTP accept 1 s at least. */
  timeoutMs?: number;
}

interface ClientCase {
  name: string;
  start(): Promise<Twin>;
  /** The adapter's connection test against `localhost` on `port`. */
  probe(port: number, options?: ProbeOptions): Promise<unknown>;
}

const options = { destinations: LOOPBACK, resolve };
const ftp = createFtpChannelAdapters(options);
const { cert: CERT } = testCertificate();

const ftpsCase = (tlsMode: 'explicit' | 'implicit'): ClientCase => ({
  name: `ftps ${tlsMode}`,
  start: async () => {
    const { cert, key } = testCertificate();
    return startFtpTlsStub({ tls: tlsMode, cert, key, password: PASSWORD });
  },
  probe: (port, o = {}) =>
    ftp.ftpsInbound.test(
      ftpsInboundSettingsSchema.parse({
        host: 'localhost',
        port,
        username: 'spur',
        inboundPath: '/in',
        tlsMode,
        caCertificate: CERT,
        timeoutMs: o.timeoutMs ?? 2_000,
      }),
      { password: o.password ?? PASSWORD },
    ),
});

const CASES: ClientCase[] = [
  {
    name: 'sftp',
    start: startSshTwin,
    probe: (port, o = {}) =>
      createSftpInboundAdapter(options).test(
        sftpInboundSettingsSchema.parse({
          host: 'localhost',
          port,
          username: 'spur',
          hostKeys: [HOST_FINGERPRINT],
          inboundPath: '/in',
          connectTimeoutMs: o.timeoutMs ?? 2_000,
        }),
        { password: o.password ?? PASSWORD },
      ),
  },
  {
    name: 'ftp',
    start: () => startFtpTlsStub({ tls: 'none', password: PASSWORD }),
    probe: (port, o = {}) =>
      ftp.ftpInbound.test(
        ftpInboundSettingsSchema.parse({
          host: 'localhost',
          port,
          username: 'spur',
          inboundPath: '/in',
          timeoutMs: o.timeoutMs ?? 2_000,
        }),
        { password: o.password ?? PASSWORD },
      ),
  },
  ftpsCase('explicit'),
  ftpsCase('implicit'),
  {
    name: 'smtp',
    start: () => startSmtpStub({ security: 'tls', username: 'spur', password: PASSWORD }),
    probe: (port, o = {}) =>
      createSmtpOutboundAdapter(options).test(
        smtpOutboundSettingsSchema.parse({
          host: 'localhost',
          port,
          caCertificate: CERT,
          from: 'spur@sender.example',
          to: ['edi@partner.example'],
          timeoutMs: o.timeoutMs ?? 2_000,
        }),
        { username: 'spur', password: o.password ?? PASSWORD },
      ),
  },
  {
    name: 'imap',
    start: startImapTwin,
    probe: (port, o = {}) =>
      createImapInboundAdapter(options).test(
        imapInboundSettingsSchema.parse({
          host: 'localhost',
          port,
          caCertificate: CERT,
          timeoutMs: o.timeoutMs ?? 2_000,
        }),
        { username: 'spur', password: o.password ?? PASSWORD },
      ),
  },
  {
    name: 'pop3',
    start: () => startPop3Stub({ security: 'tls', username: 'spur', password: PASSWORD }),
    probe: (port, o = {}) =>
      createPop3InboundAdapter(options).test(
        pop3InboundSettingsSchema.parse({
          host: 'localhost',
          port,
          caCertificate: CERT,
          timeoutMs: o.timeoutMs ?? 2_000,
        }),
        { username: 'spur', password: o.password ?? PASSWORD },
      ),
  },
];
const table = CASES.map((c) => [c.name, c] as const);

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});
async function started<T extends { close(): Promise<void> }>(thing: Promise<T>): Promise<T> {
  const value = await thing;
  stops.push(() => value.close());
  return value;
}

beforeAll(() => {
  // Generated once, before the clocks of the timing tests start.
  testCertificate();
});
afterAll(() => {
  order = [V6, V4];
});

describe('every checked address is tried in order (WP-414)', () => {
  it.each(table)(
    'REQ-SEC-012 REQ-CH-005 %s tries the next checked address after a refused connect (AC1)',
    async (_name, c) => {
      const twin = await started(c.start());
      order = [V6, V4];
      await expect(c.probe(twin.port)).resolves.toMatchObject({ ok: true });
      if (twin.connections !== undefined) expect(twin.connections()).toBe(1);
    },
  );

  it.each(table)(
    'REQ-SEC-012 CR-038 %s refuses a name with one allowed and one refused address before any connection (AC2)',
    async (_name, c) => {
      const counting = await started(listener(V4));
      const answers = new Set<string>();
      for (const addresses of [
        [V4, '10.0.0.5'],
        ['10.0.0.5', V4],
        [V6, 'fd00::5'],
      ]) {
        order = addresses;
        const error = await failure(c.probe(counting.port));
        answers.add(`${error.code}|${error.message}|${JSON.stringify(error.details)}`);
      }
      expect([...answers]).toEqual([
        `CHANNEL_UNREACHABLE|${DESTINATION_REFUSED_MESSAGE}|{"failure":"destination"}`,
      ]);
      expect(counting.count()).toBe(0);
    },
  );

  it.each(table)(
    'REQ-CH-006 %s does not try the next address after refused credentials (AC3)',
    async (_name, c) => {
      const twin = await started(c.start());
      // A listener on the second address, same port: it must see no connection.
      const second = await started(listener(V6, twin.port));
      order = [V4, V6];
      const error = await failure(c.probe(twin.port, { password: WRONG }));
      expect(error.code).toBe('CHANNEL_AUTH');
      expect(second.count()).toBe(0);
      if (twin.connections !== undefined) expect(twin.connections()).toBe(1);
    },
  );

  it.each(table)(
    'REQ-SEC-012 REQ-CH-005 %s fails CHANNEL_UNREACHABLE when every address refuses the connection (AC4)',
    async (_name, c) => {
      const port = await closedPort();
      order = [V6, V4];
      const startedAt = performance.now();
      const error = await failure(c.probe(port, { timeoutMs: 1_000 }));
      expect(error.code).toBe('CHANNEL_UNREACHABLE');
      expect(error.details).toEqual({ failure: 'connect' });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
    },
  );

  it.each(table)(
    'REQ-SEC-012 REQ-CH-005 %s ends within its connect timeout when no address answers (AC4)',
    async (_name, c) => {
      // Both addresses accept the connection and never speak: each attempt can only time out.
      const first = await started(listener(V4));
      const second = await started(listener(V6, first.port));
      order = [V6, V4];
      const startedAt = performance.now();
      const error = await failure(c.probe(first.port, { timeoutMs: 1_000 }));
      const elapsed = performance.now() - startedAt;
      expect(error.code).toBe('CHANNEL_UNREACHABLE');
      // The connect timeout plus a small margin, never one timeout per address.
      expect(elapsed).toBeLessThan(1_000 + 600);
      expect(second.count() + first.count()).toBeGreaterThan(0);
    },
  );
});

describe('explicit and implicit FTPS check the certificate against the configured name (WP-414)', () => {
  const named = certificateFor('partner.test', 'DNS:partner.test');
  const addressOnly = certificateFor('127.0.0.1', 'IP:127.0.0.1');

  const probe = (port: number, tlsMode: 'explicit' | 'implicit', ca: string) =>
    ftp.ftpsInbound.test(
      ftpsInboundSettingsSchema.parse({
        host: 'partner.test',
        port,
        username: 'spur',
        inboundPath: '/in',
        tlsMode,
        caCertificate: ca,
        timeoutMs: 2_000,
      }),
      { password: PASSWORD },
    );

  it.each(['explicit', 'implicit'] as const)(
    'REQ-CH-006 REQ-SEC-004 %s FTPS accepts a partner.test certificate on the checked address 127.0.0.1 (AC5)',
    async (tlsMode) => {
      order = [V4];
      const stub = await started(startFtpTlsStub({ tls: tlsMode, ...named, password: PASSWORD }));
      await expect(probe(stub.port, tlsMode, named.cert)).resolves.toMatchObject({ ok: true });
    },
  );

  it.each(['explicit', 'implicit'] as const)(
    'REQ-CH-006 REQ-SEC-004 %s FTPS refuses a certificate that names only the address 127.0.0.1 (AC5)',
    async (tlsMode) => {
      order = [V4];
      const stub = await started(
        startFtpTlsStub({ tls: tlsMode, ...addressOnly, password: PASSWORD }),
      );
      const error = await failure(probe(stub.port, tlsMode, addressOnly.cert));
      expect(error).toMatchObject({ code: 'CHANNEL_AUTH', details: { failure: 'certificate' } });
      // Refused before the login: the password never reached the server.
      expect(stub.commands).not.toContain('PASS');
    },
  );
});

describe('errors of the address attempts (WP-414)', () => {
  it('REQ-CON-004 REQ-CON-008 no failure detail names an address, host or secret (AC7)', async () => {
    const errors: SpurError[] = [];
    const port = await closedPort();
    for (const c of CASES) {
      order = [V6, V4];
      errors.push(await failure(c.probe(port, { timeoutMs: 1_000 })));
      const twin = await started(c.start());
      order = [V4, V6];
      errors.push(await failure(c.probe(twin.port, { password: WRONG })));
    }
    expect(errors.every((e) => isSpurError(e))).toBe(true);
    const written = JSON.stringify(errors.map((e) => ({ ...e.toJSON(), message: e.message })));
    for (const leak of ['localhost', V4, '::1', String(port), PASSWORD, WRONG]) {
      expect(written).not.toContain(leak);
    }
  });
});

/**
 * An implicit-TLS SMTP server (RFC 5321, RFC 4954) that closes the connection without a word
 * at one stage: right after AUTH, or after the message data (before its reply).
 */
async function startClosingSmtp(closeAfter: 'auth' | 'data'): Promise<Twin> {
  const { cert, key } = testCertificate();
  let connections = 0;
  const server = createTlsServer({ cert, key }, (socket) => {
    track(socket);
    const send = (text: string) => socket.write(`${text}\r\n`);
    let buffer = '';
    let data = false;
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== '.') continue;
          data = false;
          if (closeAfter === 'data') socket.destroy();
          else send('250 queued');
          continue;
        }
        const verb = (line.split(' ')[0] ?? '').toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') send('250-twin\r\n250 AUTH PLAIN');
        else if (verb === 'AUTH') {
          if (closeAfter === 'auth') socket.destroy();
          else send('235 ok');
        } else if (verb === 'DATA') {
          data = true;
          send('354 go on');
        } else if (verb === 'QUIT') {
          send('221 bye');
          socket.end();
        } else send('250 ok');
      }
    });
    send('220 twin ready');
  });
  server.on('connection', () => {
    connections++;
  });
  await new Promise<void>((done) => server.listen(0, V4, done));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    },
  };
}

describe('smtp never tries another address once the session has started (WP-414)', () => {
  const clock = new TestClock('2026-12-25T10:00:00.000Z');
  const smtp = createSmtpOutboundAdapter(options);
  const settings = (port: number) =>
    smtpOutboundSettingsSchema.parse({
      host: 'localhost',
      port,
      caCertificate: CERT,
      from: 'spur@sender.example',
      to: ['edi@partner.example'],
      timeoutMs: 2_000,
    });
  const secrets = { username: 'spur', password: PASSWORD };
  const bytes = Buffer.from('UNA:+.? PAYLOAD');
  const file: OutgoingFile = {
    artifactId: '0190a8f0-0000-7000-8000-0000000000a7',
    filename: 'INVOIC_7.edi',
    size: bytes.length,
    sha256: '0'.repeat(64),
    open: async () => Readable.from([bytes]),
  };
  const ctx = (s: unknown): ChannelCtx => ({
    tenantId: '0190a8f0-0000-7000-8000-000000000001',
    channel: {
      id: '0190a8f0-0000-7000-8000-0000000000c7',
      code: 'smtp-out',
      name: 'smtp',
      direction: 'out',
      type: 'smtp',
      settings: s as CompiledChannel['settings'],
      secretRef: 'channel/smtp',
      timezone: 'UTC',
      archive: false,
    },
    runId: '0190a8f0-0000-7000-8000-0000000000f7',
    clock,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    signal: new AbortController().signal,
  });

  it('REQ-CH-006 smtp test and send do not try the next address after a silent close following AUTH (AC3)', async () => {
    const twin = await started(startClosingSmtp('auth'));
    const second = await started(listener(V6, twin.port));
    order = [V4, V6];
    const s = settings(twin.port);
    const tested = await failure(smtp.test(s, secrets));
    expect(tested.code).toBe('CHANNEL_UNREACHABLE');
    const sent = await failure(smtp.send(ctx(s), file, s, secrets));
    expect(sent.code).toBe('CHANNEL_UNREACHABLE');
    expect(twin.connections?.()).toBe(2);
    expect(second.count()).toBe(0);
  });

  it('REQ-ENG-006 smtp send does not try the next address after a silent close following the message data (AC3)', async () => {
    const twin = await started(startClosingSmtp('data'));
    const second = await started(listener(V6, twin.port));
    order = [V4, V6];
    const s = settings(twin.port);
    const sent = await failure(smtp.send(ctx(s), file, s, secrets));
    expect(sent.code).toBe('CHANNEL_UNREACHABLE');
    expect(twin.connections?.()).toBe(1);
    expect(second.count()).toBe(0);
  });
});

describe('a later address gets only what is left of the connect timeout (WP-414, Q-625)', () => {
  /** A listener that greets with `greeting` after `delayMs`, then never answers. */
  async function slowGreeter(
    host: string,
    greeting: string | undefined,
    delayMs: number,
    tls = false,
    port = 0,
  ) {
    const { cert, key } = testCertificate();
    const onSocket = (socket: Socket) => {
      track(socket);
      socket.resume();
      if (greeting !== undefined) {
        setTimeout(() => socket.writable && socket.write(`${greeting}\r\n`), delayMs);
      }
    };
    const server = tls ? createTlsServer({ cert, key }, onSocket) : createServer(onSocket);
    await new Promise<void>((done) => server.listen({ port, host }, done));
    const value = {
      port: (server.address() as AddressInfo).port,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await closeServer(server);
      },
    };
    stops.push(value.close);
    return value;
  }

  it('REQ-SEC-012 Q-625 pop3 holds a later attempt, greeting included, to the time left (AC4)', async () => {
    // First address: connects, then refuses with an error greeting late, which moves on.
    const first = await slowGreeter(V6, '-ERR busy', 600, true);
    // Second address: connects and never greets.
    await slowGreeter(V4, undefined, 0, true, first.port);
    order = [V6, V4];
    const startedAt = performance.now();
    const error = await failure(
      createPop3InboundAdapter(options).test(
        pop3InboundSettingsSchema.parse({
          host: 'localhost',
          port: first.port,
          caCertificate: CERT,
          timeoutMs: 1_000,
        }),
        { username: 'spur', password: PASSWORD },
      ),
    );
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(performance.now() - startedAt).toBeLessThan(1_000 + 400);
  });

  it('REQ-SEC-012 Q-625 pop3 bounds the connect and the greeting together by the time left (AC4)', async () => {
    // Connects and never greets: without the limit the greeting alone could take 5 s.
    const stub = await slowGreeter(V4, undefined, 0, true);
    const startedAt = performance.now();
    const error = await failure(
      connectPop3(
        {
          host: V4,
          port: stub.port,
          security: 'tls',
          tls: { ca: CERT, servername: 'localhost' },
          timeoutMs: 5_000,
          connectTimeoutMs: 400,
          maxReplyBytes: 1024,
        },
        'spur',
        PASSWORD,
      ),
    );
    expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE', details: { failure: 'timeout' } });
    expect(performance.now() - startedAt).toBeLessThan(400 + 400);
  });

  it('REQ-SEC-012 Q-625 imap bounds a later connect as a whole by the time left (AC4)', async () => {
    // Greets at once, then never answers: imapflow would wait for its socket timeout.
    const stub = await slowGreeter(V4, '* OK [CAPABILITY IMAP4rev1] ready', 0, true);
    const startedAt = performance.now();
    const error = await failure(
      connectImap(
        {
          host: V4,
          servername: 'localhost',
          port: stub.port,
          security: 'tls',
          caCertificate: CERT,
          timeoutMs: 5_000,
          connectTimeoutMs: 400,
          mailbox: 'INBOX',
          maxMessageBytes: 1024,
        } as Parameters<typeof connectImap>[0],
        { username: 'spur', password: PASSWORD },
      ),
    );
    expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE', details: { failure: 'timeout' } });
    expect(performance.now() - startedAt).toBeLessThan(400 + 400);
  });

  it('REQ-SEC-012 Q-625 smtp bounds a later setup (connect, greeting, TLS) by the time left (AC4)', async () => {
    const stub = await slowGreeter(V4, undefined, 0, true);
    const s = smtpOutboundSettingsSchema.parse({
      host: 'localhost',
      port: stub.port,
      caCertificate: CERT,
      from: 'spur@sender.example',
      to: ['edi@partner.example'],
      timeoutMs: 5_000,
    });
    const mailer = smtpTransport(s, {}, { host: V4, servername: 'localhost' }, 400);
    const startedAt = performance.now();
    const error = await mailer.verify().then(
      () => undefined,
      (e: unknown) => e,
    );
    mailer.close();
    expect(error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(performance.now() - startedAt).toBeLessThan(400 + 400);
  });
});
