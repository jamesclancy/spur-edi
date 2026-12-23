import { createServer, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import { testCertificate } from './tls-cert.ts';

// A scripted in-process SMTP server for unit tests, written from RFC 5321, RFC 3207
// (STARTTLS) and RFC 4954 (AUTH PLAIN and LOGIN).

export interface SmtpStubOptions {
  security: 'tls' | 'starttls';
  /** Leaves STARTTLS out of the EHLO reply. */
  noStartTls?: boolean;
  username?: string;
  password?: string;
  /** Reply to RCPT TO, default `250 OK`. */
  rcptReply?: string;
  /** Reply after the DATA terminator, default `250 queued`. */
  dataReply?: string;
  /** Plaintext sent right after the STARTTLS reply, as a man in the middle would inject it. */
  startTlsInjection?: string;
  /** Called when a whole message has arrived, before the reply. */
  onMessage?: () => void;
}

export interface SmtpStub {
  port: number;
  /** Raw messages received, with their envelope. */
  messages: { from: string; to: string[]; raw: string }[];
  /** Commands received; AUTH arguments are removed. */
  commands: string[];
  /** Connections accepted. */
  connections(): number;
  close(): Promise<void>;
}

export async function startSmtpStub(options: SmtpStubOptions): Promise<SmtpStub> {
  const { cert, key } = testCertificate();
  const context = createSecureContext({ cert, key });
  const messages: SmtpStub['messages'] = [];
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const expected = Buffer.from(
    `\0${options.username ?? 'spur'}\0${options.password ?? 'pw'}`,
  ).toString('base64');

  const session = (raw: Socket) => {
    let socket: Socket =
      options.security === 'tls'
        ? new TLSSocket(raw, { isServer: true, secureContext: context })
        : raw;
    let secure = options.security === 'tls';
    let buffer = '';
    let data: string[] | undefined;
    let login: string[] | undefined;
    let envelope = { from: '', to: [] as string[] };
    const send = (line: string) => socket.write(`${line}\r\n`);
    const handle = (line: string) => {
      if (data !== undefined) {
        if (line === '.') {
          messages.push({ ...envelope, raw: data.join('\r\n') });
          data = undefined;
          options.onMessage?.();
          send(options.dataReply ?? '250 queued');
        } else data.push(line.startsWith('..') ? line.slice(1) : line);
        return;
      }
      if (login !== undefined) {
        login.push(Buffer.from(line, 'base64').toString());
        if (login.length === 1) return void send('334 UGFzc3dvcmQ6');
        const ok =
          login[0] === (options.username ?? 'spur') && login[1] === (options.password ?? 'pw');
        login = undefined;
        return void send(ok ? '235 ok' : '535 authentication failed');
      }
      const verb = line.split(' ')[0]?.toUpperCase() ?? '';
      commands.push(verb === 'AUTH' ? `AUTH ${line.split(' ')[1]}` : line);
      if (verb === 'EHLO') {
        const caps = ['250-stub'];
        if (!secure && !options.noStartTls) caps.push('250-STARTTLS');
        caps.push('250 AUTH PLAIN LOGIN');
        socket.write(`${caps.join('\r\n')}\r\n`);
      } else if (verb === 'STARTTLS' && !secure && !options.noStartTls) {
        socket.write(`220 go ahead\r\n${options.startTlsInjection ?? ''}`, 'latin1');
        socket.removeAllListeners('data');
        socket = new TLSSocket(socket, { isServer: true, secureContext: context });
        secure = true;
        socket.on('data', onData);
      } else if (verb === 'AUTH') {
        const [, mechanism, initial] = line.split(' ');
        if (mechanism?.toUpperCase() === 'LOGIN') {
          login = [];
          send('334 VXNlcm5hbWU6');
        } else send(initial === expected ? '235 ok' : '535 authentication failed');
      } else if (verb === 'MAIL') {
        envelope = { from: line.slice(10), to: [] };
        send('250 OK');
      } else if (verb === 'RCPT') {
        envelope.to.push(line.slice(8));
        send(options.rcptReply ?? '250 OK');
      } else if (verb === 'DATA') {
        data = [];
        send('354 go');
      } else if (verb === 'QUIT') {
        send('221 bye');
        socket.end();
      } else if (verb === 'RSET' || verb === 'NOOP') send('250 OK');
      else send('502 not implemented');
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        handle(line);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {});
    send('220 smtp stub ready');
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    connections++;
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    session(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    messages,
    commands,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
