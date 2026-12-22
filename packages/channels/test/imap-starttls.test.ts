import { createServer, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { connectImap } from '../src/imap/client.ts';
import { testCertificate } from './tls-cert.ts';

// A scripted plain IMAP server (RFC 9051) that answers STARTTLS and then injects plaintext,
// as a man in the middle would. imapflow guards this case (STARTTLS_INJECTION); the test pins
// that guard and its mapping, so a dependency update that loses it fails here.

let server: Server | undefined;
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function startServer(commands: string[], injection: string): Promise<number> {
  const { cert, key } = testCertificate();
  const context = createSecureContext({ cert, key });
  server = createServer((raw) => {
    sockets.add(raw);
    raw.on('error', () => {});
    let socket: Socket = raw;
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag = '', verb = ''] = line.split(' ');
        commands.push(verb.toUpperCase());
        const command = verb.toUpperCase();
        if (command === 'CAPABILITY') {
          socket.write(`* CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN\r\n${tag} OK done\r\n`);
        } else if (command === 'STARTTLS') {
          socket.write(`${tag} OK begin TLS\r\n${injection}`);
          socket.removeAllListeners('data');
          socket = new TLSSocket(socket, {
            isServer: true,
            secureContext: context,
          });
          socket.on('error', () => {});
          socket.on('data', onData);
        } else if (command === 'LOGIN' || command === 'AUTHENTICATE') {
          socket.write(`${tag} NO [AUTHENTICATIONFAILED] refused\r\n`);
        } else socket.write(`${tag} BAD unexpected\r\n`);
      }
    };
    socket.on('data', onData);
    socket.write('* OK [CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN] ready\r\n');
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return typeof address === 'object' && address !== null ? address.port : 0;
}

const connectTo = async (port: number): Promise<unknown> => {
  try {
    const session = await connectImap(
      {
        host: '127.0.0.1',
        port,
        security: 'starttls',
        caCertificate: testCertificate().cert,
        timeoutMs: 2_000,
        mailbox: 'INBOX',
        maxMessageBytes: 1024 * 1024,
      },
      { username: 'spur', password: 'imap-secret' },
    );
    await session.close();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('imap STARTTLS (WP-406)', () => {
  it('REQ-SEC-004 a clean STARTTLS upgrade reaches login over TLS (control)', async () => {
    const commands: string[] = [];
    const port = await startServer(commands, '');
    expect(await connectTo(port)).toMatchObject({ code: 'CHANNEL_AUTH' });
    expect(commands.some((c) => c === 'LOGIN' || c === 'AUTHENTICATE')).toBe(true);
  });

  it('REQ-SEC-004 plaintext after the STARTTLS reply fails the connection before credentials', async () => {
    const commands: string[] = [];
    const port = await startServer(commands, '* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n');
    expect(await connectTo(port)).toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
      details: { failure: 'tls' },
    });
    expect(commands).not.toContain('LOGIN');
    expect(commands).not.toContain('AUTHENTICATE');
  });
});
