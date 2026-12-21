import { createServer as createNetServer, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import { testCertificate } from './tls-cert.ts';

// A scripted in-process POP3 server for unit tests, written from RFC 1939 and RFC 2595.

export interface Pop3StubOptions {
  /** `tls`: TLS from the first byte; `starttls`: plain, with STLS offered unless `noStls`. */
  security: 'tls' | 'starttls';
  noStls?: boolean;
  username?: string;
  password?: string;
  /** Never sends the greeting, to test timeouts. */
  silent?: boolean;
  /** Plaintext sent right after the STLS reply, as a man in the middle would inject it. */
  stlsInjection?: string;
}

export interface Pop3Stub {
  port: number;
  /** Messages by unique id, in order. */
  messages: Map<string, Buffer>;
  /** Commands received, with the PASS argument removed. */
  commands: string[];
  close(): Promise<void>;
}

export async function startPop3Stub(options: Pop3StubOptions): Promise<Pop3Stub> {
  const { cert, key } = testCertificate();
  const context = createSecureContext({ cert, key });
  const messages = new Map<string, Buffer>();
  const commands: string[] = [];
  const sockets = new Set<Socket>();

  const session = (raw: Socket): void => {
    let socket: Socket =
      options.security === 'tls'
        ? new TLSSocket(raw, { isServer: true, secureContext: context })
        : raw;
    let user: string | undefined;
    let authed = false;
    let snapshot: [string, Buffer][] = [];
    const deleted = new Set<number>();
    let buffer = '';
    const send = (line: string) => socket.write(`${line}\r\n`);
    const message = (n: number) => (deleted.has(n) ? undefined : snapshot[n - 1]);
    const handle = (line: string): void => {
      const [verb = '', ...args] = line.split(' ');
      const command = verb.toUpperCase();
      commands.push(command === 'PASS' ? 'PASS' : line);
      if (command === 'STLS' && options.security === 'starttls' && !options.noStls) {
        socket.write(`+OK begin TLS\r\n${options.stlsInjection ?? ''}`, 'latin1');
        socket.removeAllListeners('data');
        socket = new TLSSocket(socket, { isServer: true, secureContext: context });
        socket.on('data', onData);
        return;
      }
      if (command === 'USER') {
        user = args[0];
        send('+OK');
      } else if (command === 'PASS') {
        authed =
          user === (options.username ?? 'spur') && args.join(' ') === (options.password ?? 'pw');
        snapshot = [...messages.entries()];
        send(authed ? '+OK maildrop ready' : '-ERR invalid login');
      } else if (command === 'QUIT') {
        for (const n of deleted) messages.delete(snapshot[n - 1]?.[0] ?? '');
        send('+OK bye');
        socket.end();
      } else if (!authed) {
        send('-ERR not allowed');
      } else if (command === 'STAT') {
        const live = snapshot.filter((_, i) => !deleted.has(i + 1));
        send(`+OK ${live.length} ${live.reduce((t, [, b]) => t + b.length, 0)}`);
      } else if (command === 'UIDL' || command === 'LIST') {
        send('+OK');
        snapshot.forEach(([uid, body], i) => {
          if (!deleted.has(i + 1)) send(`${i + 1} ${command === 'UIDL' ? uid : body.length}`);
        });
        send('.');
      } else if (command === 'RETR') {
        const found = message(Number(args[0]));
        if (found === undefined) send('-ERR no such message');
        else {
          const text = found[1].toString('latin1').replace(/(^|\r\n)\./g, '$1..');
          socket.write(`+OK\r\n${text}${text.endsWith('\r\n') ? '' : '\r\n'}.\r\n`, 'latin1');
        }
      } else if (command === 'DELE') {
        const n = Number(args[0]);
        if (message(n) === undefined) send('-ERR no such message');
        else {
          deleted.add(n);
          send('+OK');
        }
      } else send('-ERR unknown command');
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
    if (!options.silent) send('+OK POP3 stub ready');
  };

  const server: Server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    session(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    messages,
    commands,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
