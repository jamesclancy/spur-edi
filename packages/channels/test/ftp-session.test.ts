import { createServer, type Server, type Socket } from 'node:net';
import type { PeerCertificate } from 'node:tls';
import { Client } from 'basic-ftp';
import { afterEach, describe, expect, it } from 'vitest';
import { ChannelFailure } from '../src/errors.ts';
import {
  basicFtpClientFactory,
  CERT_PIN_MISMATCH,
  type FtpClientFactory,
  ftpCommand,
  ftpsTlsOptions,
  openFtpSession,
  remoteJoin,
  toFtpChannelError,
  withFtpSession,
} from '../src/ftp/session.ts';
import { StubFtpError, StubFtpServer } from './ftp-stub.ts';
import { OFF } from './helpers.ts';

const settings = { host: 'localhost', username: 'spur', timeoutMs: 1_000 };

function cert(cn: string, fingerprint256: string): PeerCertificate {
  // Only the fields tls.checkServerIdentity and the pin check read.
  return { subject: { CN: cn }, fingerprint256 } as unknown as PeerCertificate;
}

const FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase());
const FP_COLON = FP.join(':');

describe('ftp error mapping (REQ-CH-005)', () => {
  it('REQ-CH-005 a 530 reply maps to CHANNEL_AUTH in any step', () => {
    expect(toFtpChannelError(new StubFtpError(530)).code).toBe('CHANNEL_AUTH');
    expect(toFtpChannelError(new StubFtpError(530), 'connect').code).toBe('CHANNEL_AUTH');
  });

  it('REQ-CH-005 any refused reply during login maps to CHANNEL_AUTH', () => {
    expect(toFtpChannelError(new StubFtpError(421), 'login').code).toBe('CHANNEL_AUTH');
  });

  it('REQ-CH-005 a refused AUTH TLS maps to CHANNEL_UNREACHABLE', () => {
    expect(toFtpChannelError(new StubFtpError(534), 'tls').code).toBe('CHANNEL_UNREACHABLE');
  });

  it('REQ-CH-005 a refused greeting or 421 maps to CHANNEL_UNREACHABLE', () => {
    expect(toFtpChannelError(new StubFtpError(500), 'connect').code).toBe('CHANNEL_UNREACHABLE');
    expect(toFtpChannelError(new StubFtpError(421)).code).toBe('CHANNEL_UNREACHABLE');
  });

  it('REQ-CH-005 a refused command (553 permission denied) maps to CHANNEL_REJECTED', () => {
    const error = toFtpChannelError(new StubFtpError(553, "Can't open that file: secret/path"));
    expect(error.code).toBe('CHANNEL_REJECTED');
    expect(error.message).not.toContain('secret/path');
  });

  it('REQ-CH-006 a pin mismatch and a self-signed certificate map to CHANNEL_AUTH', () => {
    const pin = Object.assign(new Error('pin'), { code: CERT_PIN_MISMATCH });
    expect(toFtpChannelError(pin).code).toBe('CHANNEL_AUTH');
    const selfSigned = Object.assign(new Error('self-signed (control socket)'), {
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });
    expect(toFtpChannelError(selfSigned, 'tls').code).toBe('CHANNEL_AUTH');
  });

  it('REQ-CH-005 basic-ftp timeouts and closed sockets map to CHANNEL_UNREACHABLE', () => {
    expect(toFtpChannelError(new Error('Timeout (control socket)')).code).toBe(
      'CHANNEL_UNREACHABLE',
    );
    const closed = Object.assign(new Error('Client is closed because Timeout (data socket)'), {
      code: '0',
    });
    expect(toFtpChannelError(closed).code).toBe('CHANNEL_UNREACHABLE');
    expect(
      toFtpChannelError(new Error('Server sent FIN packet unexpectedly, closing connection.')),
    ).toMatchObject({ code: 'CHANNEL_UNREACHABLE', details: { failure: 'reset' } });
    for (const message of [
      'Server closed connection unexpectedly.',
      'Client is closed because Server closed connection unexpectedly.',
    ]) {
      expect(toFtpChannelError(Object.assign(new Error(message), { code: '0' }))).toMatchObject({
        code: 'CHANNEL_UNREACHABLE',
        details: { failure: 'reset' },
      });
    }
    expect(toFtpChannelError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).code).toBe(
      'CHANNEL_UNREACHABLE',
    );
  });

  it('REQ-CH-005 WP-716 AC4 a reset wrapped in a message-only basic-ftp error maps to CHANNEL_UNREACHABLE', () => {
    for (const reason of [
      'read ECONNRESET (control socket)',
      'write EPIPE (control socket)',
      'read ECONNABORTED (control socket)',
      'Client is closed because read ECONNRESET (control socket)',
    ]) {
      const wrapped = new Error(
        `None of the available transfer strategies work. Last error response was 'Error: ${reason}'.`,
      );
      expect(toFtpChannelError(wrapped)).toMatchObject({
        code: 'CHANNEL_UNREACHABLE',
        details: { failure: 'reset' },
      });
    }
    // A wrapped failure that is not a cut stays INTERNAL.
    const parse = new Error(
      "None of the available transfer strategies work. Last error response was 'Error: Can't parse PASV response'.",
    );
    expect(toFtpChannelError(parse).code).toBe('INTERNAL');
  });

  it('REQ-CH-005 classified failures and unknown errors pass through toChannelError', () => {
    expect(toFtpChannelError(new ChannelFailure('rejected')).code).toBe('CHANNEL_REJECTED');
    expect(toFtpChannelError(new Error('something else')).code).toBe('INTERNAL');
    expect(toFtpChannelError('not an error').code).toBe('INTERNAL');
    const spur = toFtpChannelError(new StubFtpError(530));
    expect(toFtpChannelError(spur)).toBe(spur);
  });

  it('REQ-CH-005 ftpCommand maps a failure of the wrapped command', async () => {
    await expect(
      ftpCommand(async () => Promise.reject(new StubFtpError(550))),
    ).rejects.toMatchObject({ code: 'CHANNEL_REJECTED' });
    await expect(ftpCommand(async () => 7)).resolves.toBe(7);
  });
});

describe('ftps TLS options (REQ-CH-006, REQ-SEC-004)', () => {
  it('REQ-SEC-004 validates the chain and requires TLS 1.2 or the configured minimum', () => {
    const tls = ftpsTlsOptions({ ...settings, tlsMode: 'explicit' });
    expect(tls).toMatchObject({
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      host: 'localhost',
    });
    expect(tls.ca).toBeUndefined();
    const strict = ftpsTlsOptions({
      ...settings,
      minTlsVersion: 'TLSv1.3',
      caCertificate: 'PEM',
    });
    expect(strict).toMatchObject({ minVersion: 'TLSv1.3', ca: 'PEM' });
  });

  it('REQ-CH-006 the host name check still applies', () => {
    const tls = ftpsTlsOptions(settings);
    expect(tls.checkServerIdentity?.('localhost', cert('other.example', FP_COLON))).toBeInstanceOf(
      Error,
    );
    expect(tls.checkServerIdentity?.('localhost', cert('localhost', FP_COLON))).toBeUndefined();
  });

  it('REQ-CH-006 ftps pinned fingerprint match passes and mismatch fails', () => {
    const pinned = ftpsTlsOptions({
      ...settings,
      certificateFingerprints: [FP.join('').toLowerCase()],
    });
    expect(pinned.checkServerIdentity?.('localhost', cert('localhost', FP_COLON))).toBeUndefined();
    const wrong = ftpsTlsOptions({ ...settings, certificateFingerprints: ['ff'.repeat(32)] });
    const error = wrong.checkServerIdentity?.('localhost', cert('localhost', FP_COLON));
    expect(error).toMatchObject({ code: CERT_PIN_MISMATCH });
    expect(toFtpChannelError(error).code).toBe('CHANNEL_AUTH');
  });
});

describe('openFtpSession steps', () => {
  it('REQ-CH-005 plain ftp: connect, OPTS UTF8, login, defaults; no TLS', async () => {
    const server = new StubFtpServer();
    const client = await openFtpSession(
      settings,
      { password: 'stub-pass' },
      { ...OFF, clientFactory: server.factory },
    );
    client.close();
    expect(server.calls).toEqual([
      'new:1000',
      'connect:localhost:21',
      'send:OPTS UTF8 ON',
      'login:spur',
      'useDefaultSettings',
      'close',
    ]);
  });

  it('REQ-CH-006 explicit TLS sends AUTH TLS before login', async () => {
    const server = new StubFtpServer();
    const client = await openFtpSession(
      { ...settings, tlsMode: 'explicit', port: 2121 },
      { password: 'stub-pass' },
      { ...OFF, clientFactory: server.factory },
    );
    client.close();
    expect(server.calls.slice(1, 4)).toEqual([
      'connect:localhost:2121',
      'useTLS',
      'send:OPTS UTF8 ON',
    ]);
    expect(server.lastTls).toMatchObject({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  it('REQ-CH-006 implicit TLS connects with TLS on port 990 by default', async () => {
    const server = new StubFtpServer();
    const client = await openFtpSession(
      { ...settings, tlsMode: 'implicit' },
      { password: 'stub-pass' },
      { ...OFF, clientFactory: server.factory },
    );
    client.close();
    expect(server.calls[1]).toBe('connectImplicitTLS:localhost:990');
    expect(server.calls).not.toContain('useTLS');
    expect(server.lastTls).toMatchObject({ rejectUnauthorized: true });
  });

  it('REQ-CH-005 wrong password gives CHANNEL_AUTH and closes the client', async () => {
    const server = new StubFtpServer();
    await expect(
      openFtpSession(settings, { password: 'nope' }, { ...OFF, clientFactory: server.factory }),
    ).rejects.toMatchObject({ code: 'CHANNEL_AUTH' });
    expect(server.closed).toBe(1);
  });

  it('REQ-CH-005 a refused AUTH TLS gives CHANNEL_UNREACHABLE', async () => {
    const server = new StubFtpServer();
    server.failOn('useTLS', new StubFtpError(502));
    await expect(
      openFtpSession(
        { ...settings, tlsMode: 'explicit' },
        { password: 'stub-pass' },
        { ...OFF, clientFactory: server.factory },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
  });

  it('remoteJoin joins with one slash', () => {
    expect(remoteJoin('/in', 'a.edi')).toBe('/in/a.edi');
    expect(remoteJoin('/in/', 'a.edi')).toBe('/in/a.edi');
  });
});

describe('basic-ftp against local sockets (REQ-CH-005)', () => {
  const servers: Server[] = [];
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.destroy();
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  const listen = async (onConnection: (socket: Socket) => void): Promise<number> => {
    const server = createServer((socket) => {
      sockets.push(socket);
      onConnection(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return address.port;
  };

  it('REQ-CH-005 closed port gives CHANNEL_UNREACHABLE', async () => {
    const port = await listen(() => {});
    await new Promise((r) => servers.pop()?.close(r));
    await expect(
      openFtpSession(
        { ...settings, host: '127.0.0.1', port },
        { password: 'x' },
        { ...OFF, clientFactory: basicFtpClientFactory },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_UNREACHABLE', details: { failure: 'connect' } });
  });

  it('REQ-CH-005 a server that never greets gives CHANNEL_UNREACHABLE by timeout', async () => {
    const port = await listen(() => {});
    await expect(
      openFtpSession(
        { ...settings, host: '127.0.0.1', port },
        { password: 'x' },
        { ...OFF, clientFactory: basicFtpClientFactory },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_UNREACHABLE', details: { failure: 'timeout' } });
  });

  it('REQ-CH-005 a 530 reply to PASS gives CHANNEL_AUTH', async () => {
    const port = await listen((socket) => {
      socket.write('220 ready\r\n');
      socket.on('data', (data) => {
        const line = data.toString();
        if (line.startsWith('USER')) socket.write('331 password please\r\n');
        else if (line.startsWith('PASS')) socket.write('530 Login authentication failed\r\n');
        else socket.write('500 unknown\r\n');
      });
    });
    await expect(
      openFtpSession(
        { ...settings, host: '127.0.0.1', port },
        { password: 'x' },
        { ...OFF, clientFactory: basicFtpClientFactory },
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_AUTH' });
  });

  // WP-716 AC4 (backlog #309 run): the server cuts the control connection before the listing,
  // with a FIN or a RST, either when the client asks for a data connection or while it is idle
  // after the login. A real basic-ftp client against a scripted server, so the cut is exact.
  const cutBeforeListing = (how: 'close' | 'reset', when: 'epsv' | 'idle') =>
    listen((socket) => {
      socket.on('error', () => {});
      const cut = () => (how === 'reset' ? socket.resetAndDestroy() : socket.end());
      let logins = 0;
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
          else if (verb === 'EPSV' || verb === 'PASV' || verb === 'LIST') cut();
          else if (verb === 'OPTS' && ++logins === 2 && when === 'idle') {
            // The last command of the session setup: answer it, then cut while idle.
            socket.write('200 ok\r\n', () => setTimeout(cut, 20));
          } else socket.write('200 ok\r\n');
        }
      });
      socket.write('220 ready\r\n');
    });

  // basic-ftp's own passive mode wraps the last failure in a message-only error; the
  // ftp-drop integration test's client used it when it returned INTERNAL.
  const defaultPassive: FtpClientFactory = (timeoutMs) => new Client(timeoutMs);
  for (const [mode, factory] of [
    ['checked', basicFtpClientFactory],
    ['basic-ftp', defaultPassive],
  ] as const) {
    for (const how of ['close', 'reset'] as const) {
      for (const when of ['epsv', 'idle'] as const) {
        it(`REQ-CH-005 WP-716 AC4 ${mode} passive mode: a server ${how} ${when === 'epsv' ? 'on the data connection request' : 'while idle'} before the listing gives CHANNEL_UNREACHABLE`, async () => {
          const port = await cutBeforeListing(how, when);
          const error = await withFtpSession(
            { ...settings, host: '127.0.0.1', port },
            { password: 'x' },
            { ...OFF, clientFactory: factory },
            async (client) => {
              if (when === 'idle') await new Promise((r) => setTimeout(r, 100));
              return client.list('/in');
            },
          ).catch((e: unknown) => e);
          expect(error).toMatchObject({ code: 'CHANNEL_UNREACHABLE' });
        });
      }
    }
  }
});
