import { connect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { Probe } from '../runner.ts';

/**
 * Probes for the mail twins, which serve only TLS on the host (WP-406b, REQ-SEC-004): Mailpit
 * must offer STARTTLS and complete it, GreenMail must greet over implicit TLS. Every handshake
 * verifies the server certificate against the dev-only CA, for the name `localhost`.
 */

const MAX_LINE_BYTES = 4096;
/** The name in the dev-only server certificate that clients on the host verify. */
export const MAIL_TLS_SERVERNAME = 'localhost';

interface LineSession {
  next(): Promise<string>;
  write(line: string): void;
  /** Stops reading, so the socket can be handed to a TLS upgrade. */
  detach(): void;
}

function lineSession(socket: Socket): LineSession {
  let buffer = '';
  const queue: string[] = [];
  let failure: Error | undefined;
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | undefined;
  const settle = (): void => {
    if (!waiter) return;
    const line = queue.shift();
    if (line !== undefined) {
      waiter.resolve(line);
      waiter = undefined;
    } else if (failure) {
      waiter.reject(failure);
      waiter = undefined;
    }
  };
  const fail = (err: Error): void => {
    failure ??= err;
    settle();
  };
  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString('latin1');
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      queue.push(buffer.slice(0, end).replace(/\r$/, ''));
      buffer = buffer.slice(end + 1);
    }
    if (buffer.length > MAX_LINE_BYTES) fail(new Error('line too long'));
    settle();
  };
  const onError = (err: Error): void => fail(err);
  const onClose = (): void => fail(new Error('connection closed before the expected line'));
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  return {
    next: () =>
      new Promise<string>((resolve, reject) => {
        waiter = { resolve, reject };
        settle();
      }),
    write: (line) => {
      socket.write(`${line}\r\n`);
    },
    detach: () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.pause();
    },
  };
}

/** Runs `work` with a socket that is destroyed on return, on failure and when `signal` fires. */
async function withSocket<T>(
  open: () => Socket,
  signal: AbortSignal,
  work: (socket: Socket, track: (s: Socket) => void) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new Error('aborted');
  const sockets: Socket[] = [];
  const track = (s: Socket): void => {
    s.on('error', () => undefined);
    sockets.push(s);
  };
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const socket = open();
    track(socket);
    return await Promise.race([work(socket, track), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    // Outermost first: a TLS socket is destroyed before the plain socket it wraps.
    for (const s of sockets.reverse()) s.destroy();
  }
}

const expectLine = (line: string, pattern: RegExp, what: string): void => {
  if (!pattern.test(line))
    throw new Error(`unexpected ${what}: ${JSON.stringify(line.slice(0, 80))}`);
};

/** Resolves once the TLS handshake on `socket` (already connecting) completes and verifies. */
const secured = (socket: ReturnType<typeof tlsConnect>): Promise<void> =>
  new Promise((resolve, reject) => {
    socket.once('secureConnect', () => {
      if (socket.authorized) resolve();
      else reject(new Error(`certificate not trusted: ${String(socket.authorizationError)}`));
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('connection closed during the TLS handshake')));
  });

/** Implicit TLS (IMAPS, POP3S): the greeting line read over a verified TLS connection. */
export function readTlsBanner(
  host: string,
  port: number,
  ca: string,
  signal: AbortSignal,
): Promise<string> {
  return withSocket(
    () => tlsConnect({ host, port, ca, servername: MAIL_TLS_SERVERNAME }),
    signal,
    async (socket) => {
      const session = lineSession(socket);
      await secured(socket as ReturnType<typeof tlsConnect>);
      return session.next();
    },
  );
}

/**
 * SMTP with STARTTLS: greeting, EHLO advertising STARTTLS, `220` to STARTTLS, then a verified
 * TLS handshake on the same connection.
 */
export function checkSmtpStartTls(
  host: string,
  port: number,
  ca: string,
  signal: AbortSignal,
): Promise<void> {
  return withSocket(
    () => connect({ host, port }),
    signal,
    async (socket, track) => {
      const session = lineSession(socket);
      expectLine(await session.next(), /^220[ -]/, 'SMTP banner');
      session.write('EHLO stack-health.localhost');
      let starttls = false;
      for (;;) {
        const line = await session.next();
        expectLine(line, /^250[ -]/, 'EHLO reply');
        if (/^250[ -]STARTTLS\b/i.test(line)) starttls = true;
        if (line.startsWith('250 ')) break;
      }
      if (!starttls) throw new Error('SMTP server does not offer STARTTLS');
      session.write('STARTTLS');
      expectLine(await session.next(), /^220[ -]/, 'STARTTLS reply');
      session.detach();
      const tls = tlsConnect({ socket, ca, servername: MAIL_TLS_SERVERNAME });
      track(tls);
      await secured(tls);
      tls.end('QUIT\r\n');
    },
  );
}

export const IMAPS_BANNER = /^\* OK\b/;
export const POP3S_BANNER = /^\+OK\b/;

/** Mailpit: SMTP with STARTTLS on its SMTP port. */
export function mailpitProbe(host: string, smtpPort: number, ca: string): Probe {
  return { name: 'mailpit', check: (signal) => checkSmtpStartTls(host, smtpPort, ca, signal) };
}

/** GreenMail: IMAPS and POP3S both greet over verified TLS. */
export function greenmailProbe(
  host: string,
  ports: { imaps: number; pop3s: number },
  ca: string,
): Probe {
  return {
    name: 'greenmail',
    async check(signal) {
      expectLine(await readTlsBanner(host, ports.imaps, ca, signal), IMAPS_BANNER, 'IMAPS banner');
      expectLine(await readTlsBanner(host, ports.pop3s, ca, signal), POP3S_BANNER, 'POP3S banner');
    },
  };
}
