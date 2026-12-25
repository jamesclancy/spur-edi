import { connect as netConnect, type Socket } from 'node:net';
import { type ConnectionOptions, connect as tlsConnect } from 'node:tls';
import { ChannelFailure } from '../errors.ts';
import { withTimeout } from '../test-connection.ts';

// Q-050 (answered): a minimal POP3 client written from RFC 1939 (USER, PASS, STAT, LIST, UIDL,
// RETR, DELE, QUIT) and RFC 2595 (STLS). Failures are ChannelFailures or Node socket errors,
// so `toChannelError` classifies them; their messages never carry server text.

export interface Pop3Options {
  host: string;
  port: number;
  /** `tls`: TLS from the first byte; `starttls`: plain greeting, then STLS, which must succeed. */
  security: 'tls' | 'starttls';
  tls: ConnectionOptions;
  /** Limit for connecting and for each reply. */
  timeoutMs: number;
  /**
   * Limit for the connect and the greeting together, when shorter: what a later address has
   * left of the timeout (WP-414, Q-625). STLS and the login then get `timeoutMs` as usual.
   */
  connectTimeoutMs?: number | undefined;
  /** Largest multi-line reply accepted; a larger one fails as rejected. */
  maxReplyBytes: number;
}

export interface Pop3Session {
  stat(): Promise<{ count: number; size: number }>;
  /** Message numbers with their unique ids (UIDL). */
  uidl(): Promise<{ number: number; uid: string }[]>;
  /** Message numbers with their sizes in octets (LIST). */
  list(): Promise<{ number: number; size: number }[]>;
  /** The raw message, dot-unstuffed. */
  retr(number: number): Promise<Buffer>;
  dele(number: number): Promise<void>;
  /** Ends the session; deletions take effect here (RFC 1939 section 6). */
  quit(): Promise<void>;
  /** Closes the socket without QUIT, so marked deletions are not applied. Never throws. */
  close(): void;
}

const CRLF = Buffer.from('\r\n');
const TERMINATOR = Buffer.from('\r\n.\r\n');
const MAX_LINE = 8 * 1024;

interface Waiter {
  multi: boolean;
  resolve(reply: { status: string; body: Buffer }): void;
  reject(error: Error): void;
}

class Pop3Connection {
  private socket: Socket;
  private readonly options: Pop3Options;
  private buffer: Buffer = Buffer.alloc(0);
  private waiter: Waiter | undefined;
  private body: Buffer[] | undefined;
  private bodyLength = 0;
  private tail: Buffer = CRLF;
  private failure: Error | undefined;

  constructor(socket: Socket, options: Pop3Options) {
    this.socket = socket;
    this.options = options;
    this.attach(socket);
  }

  private attach(socket: Socket): void {
    socket.setTimeout(this.options.timeoutMs);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('timeout', () => this.fail(new ChannelFailure('timeout')));
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => this.fail(new ChannelFailure('reset')));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.reject(this.failure);
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    if (this.body !== undefined) this.onBody(chunk);
    else {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.pump();
    }
  }

  private pump(): void {
    while (this.waiter !== undefined && this.body === undefined) {
      const end = this.buffer.indexOf(CRLF);
      if (end === -1) {
        if (this.buffer.length > MAX_LINE) this.fail(new ChannelFailure('rejected'));
        return;
      }
      const status = this.buffer.subarray(0, end).toString('latin1');
      const rest = this.buffer.subarray(end + 2);
      this.buffer = Buffer.alloc(0);
      if (!this.waiter.multi || !status.startsWith('+OK')) {
        this.settle({ status, body: Buffer.alloc(0) });
        this.buffer = rest;
        continue;
      }
      this.body = [];
      this.bodyLength = 0;
      this.tail = CRLF;
      if (rest.length > 0) this.onBody(rest);
    }
  }

  private onBody(chunk: Buffer): void {
    const body = this.body as Buffer[];
    const window = Buffer.concat([this.tail, chunk]);
    const found = window.indexOf(TERMINATOR);
    if (found === -1) {
      body.push(chunk);
      this.bodyLength += chunk.length;
      if (this.bodyLength > this.options.maxReplyBytes) this.fail(new ChannelFailure('rejected'));
      this.tail = window.subarray(Math.max(0, window.length - 4));
      return;
    }
    // `found` counts from the start of the window, which begins `tail.length` bytes before
    // the chunk; a reply whose body is only "." ends before the first body byte.
    const end = this.bodyLength + found - this.tail.length;
    if (end > this.options.maxReplyBytes) {
      this.fail(new ChannelFailure('rejected'));
      return;
    }
    const all = Buffer.concat([...body, chunk]);
    const content = end < 0 ? Buffer.alloc(0) : Buffer.concat([all.subarray(0, end), CRLF]);
    this.buffer = all.subarray(end + TERMINATOR.length);
    this.body = undefined;
    const unstuffed = Buffer.from(
      content.toString('latin1').replace(/(^|\r\n)\.\./g, '$1.'),
      'latin1',
    );
    this.settle({ status: '+OK', body: unstuffed });
    this.pump();
  }

  private settle(reply: { status: string; body: Buffer }): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.resolve(reply);
  }

  /** Sends a command (or nothing, for the greeting) and waits for its reply. */
  request(command: string | undefined, multi = false): Promise<{ status: string; body: Buffer }> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    const reply = new Promise<{ status: string; body: Buffer }>((resolve, reject) => {
      this.waiter = { multi, resolve, reject };
    });
    if (command !== undefined) this.socket.write(`${command}\r\n`);
    this.pump();
    return reply;
  }

  /** Upgrades the plain socket to TLS after STLS (RFC 2595 section 4). */
  async startTls(): Promise<void> {
    const plain = this.socket;
    plain.removeAllListeners('data');
    // REQ-SEC-004: any byte after the STLS reply came before the handshake, in clear text,
    // and could be forged by a man in the middle (RFC 2595 section 4, like CVE-2011-0411).
    // It must never be read as a reply on the TLS session, so the connection fails instead.
    // Bytes that reach the socket from here on go to the TLS layer, never to `buffer`.
    if (this.buffer.length > 0 || this.body !== undefined) {
      this.buffer = Buffer.alloc(0);
      this.fail(new ChannelFailure('tls'));
      throw this.failure as Error;
    }
    plain.removeAllListeners('timeout');
    plain.removeAllListeners('close');
    plain.removeAllListeners('error');
    const secure = tlsConnect({ ...this.options.tls, socket: plain });
    this.socket = secure;
    this.attach(secure);
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve);
      this.waiter = { multi: false, resolve: () => {}, reject };
    });
    this.waiter = undefined;
  }

  destroy(): void {
    this.failure ??= new ChannelFailure('reset');
    this.socket.destroy();
  }
}

/** Checks a reply: `+OK` passes, anything else throws a failure of `kind`. */
async function expectOk(
  reply: Promise<{ status: string; body: Buffer }>,
  kind: 'auth' | 'tls' | 'rejected' | 'connect',
): Promise<{ status: string; body: Buffer }> {
  const result = await reply;
  if (!result.status.startsWith('+OK')) throw new ChannelFailure(kind);
  return result;
}

const scanList = (body: Buffer): string[][] =>
  body
    .toString('latin1')
    .split('\r\n')
    .filter((line) => line !== '')
    .map((line) => line.trim().split(/\s+/));

function openSocket(options: Pop3Options): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket =
      options.security === 'tls'
        ? tlsConnect({ ...options.tls, host: options.host, port: options.port })
        : netConnect({ host: options.host, port: options.port });
    socket.setTimeout(options.connectTimeoutMs ?? options.timeoutMs);
    const onError = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once('error', onError);
    socket.once('timeout', () => onError(new ChannelFailure('timeout')));
    socket.once(options.security === 'tls' ? 'secureConnect' : 'connect', () => {
      socket.removeAllListeners('error');
      socket.removeAllListeners('timeout');
      resolve(socket);
    });
  });
}

/** Connects, upgrades with STLS when asked, and logs in with USER and PASS. */
export async function connectPop3(
  options: Pop3Options,
  username: string,
  password: string,
): Promise<Pop3Session> {
  const started = performance.now();
  const connection = new Pop3Connection(await openSocket(options), options);
  try {
    const greeting = expectOk(connection.request(undefined), 'connect');
    if (options.connectTimeoutMs === undefined) await greeting;
    else {
      // The greeting gets only what the connect left of the limit.
      const left = Math.max(1, options.connectTimeoutMs - (performance.now() - started));
      await withTimeout(greeting, left);
    }
    if (options.security === 'starttls') {
      await expectOk(connection.request('STLS'), 'tls');
      await connection.startTls();
    }
    if (/[\r\n]/.test(username) || /[\r\n]/.test(password)) throw new ChannelFailure('auth');
    await expectOk(connection.request(`USER ${username}`), 'auth');
    await expectOk(connection.request(`PASS ${password}`), 'auth');
  } catch (error) {
    connection.destroy();
    throw error;
  }
  return {
    async stat() {
      const { status } = await expectOk(connection.request('STAT'), 'rejected');
      const [, count, size] = status.split(/\s+/);
      return { count: Number(count), size: Number(size) };
    },
    async uidl() {
      const { body } = await expectOk(connection.request('UIDL', true), 'rejected');
      return scanList(body).map(([n, uid]) => ({ number: Number(n), uid: uid ?? '' }));
    },
    async list() {
      const { body } = await expectOk(connection.request('LIST', true), 'rejected');
      return scanList(body).map(([n, size]) => ({ number: Number(n), size: Number(size) }));
    },
    async retr(number) {
      return (await expectOk(connection.request(`RETR ${number}`, true), 'rejected')).body;
    },
    async dele(number) {
      await expectOk(connection.request(`DELE ${number}`), 'rejected');
    },
    async quit() {
      try {
        await expectOk(connection.request('QUIT'), 'rejected');
      } finally {
        connection.destroy();
      }
    },
    close() {
      connection.destroy();
    },
  };
}
