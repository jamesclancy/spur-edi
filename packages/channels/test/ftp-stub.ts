import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ConnectionOptions } from 'node:tls';
import type { FtpClient, FtpListEntry } from '../src/ftp/session.ts';

/** An FTP reply error, shaped like basic-ftp's FTPError. */
export class StubFtpError extends Error {
  readonly code: number;
  constructor(code: number, message = `FTP ${code}`) {
    super(message);
    this.name = 'FTPError';
    this.code = code;
  }
}

export interface StubFile {
  bytes: Uint8Array;
  modifiedAt?: Date;
}

/** In-memory FTP server state shared by every stub client of one test. */
export class StubFtpServer {
  readonly files = new Map<string, StubFile>();
  readonly calls: string[] = [];
  password = 'stub-pass';
  /** Commands that fail with an error, by method name. */
  failures = new Map<string, Error>();
  sizeSupported = true;
  closed = 0;
  opened = 0;
  lastTls: ConnectionOptions | undefined;

  factory = (timeoutMs: number): FtpClient => {
    this.opened++;
    this.calls.push(`new:${timeoutMs}`);
    return new StubFtpClient(this);
  };

  failOn(method: string, error: Error): void {
    this.failures.set(method, error);
  }
}

class StubFtpClient implements FtpClient {
  private readonly server: StubFtpServer;
  constructor(server: StubFtpServer) {
    this.server = server;
  }

  private async step(name: string, detail = ''): Promise<void> {
    this.server.calls.push(detail === '' ? name : `${name}:${detail}`);
    const failure = this.server.failures.get(name);
    if (failure !== undefined) throw failure;
  }

  async connect(host: string, port: number) {
    await this.step('connect', `${host}:${port}`);
  }
  async connectImplicitTLS(host: string, port: number, tls: ConnectionOptions) {
    this.server.lastTls = tls;
    await this.step('connectImplicitTLS', `${host}:${port}`);
  }
  async useTLS(tls: ConnectionOptions) {
    this.server.lastTls = tls;
    await this.step('useTLS');
  }
  async sendIgnoringError(command: string) {
    await this.step('send', command);
  }
  async login(user: string, password: string) {
    await this.step('login', user);
    if (password !== this.server.password) throw new StubFtpError(530, 'Login incorrect');
  }
  async useDefaultSettings() {
    await this.step('useDefaultSettings');
  }
  async list(path: string): Promise<FtpListEntry[]> {
    await this.step('list', path);
    const prefix = path.endsWith('/') ? path : `${path}/`;
    const entries: FtpListEntry[] = [];
    for (const [key, file] of this.server.files) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const isFile = !rest.includes('/');
      const name = isFile ? rest : rest.slice(0, rest.indexOf('/'));
      if (entries.some((e) => e.name === name)) continue;
      entries.push({ name, size: file.bytes.length, modifiedAt: file.modifiedAt, isFile });
    }
    return entries;
  }
  async size(path: string) {
    await this.step('size', path);
    if (!this.server.sizeSupported) throw new StubFtpError(502, 'SIZE not implemented');
    const file = this.server.files.get(path);
    if (file === undefined) throw new StubFtpError(550, 'No such file');
    return file.bytes.length;
  }
  async downloadTo(destination: Writable, path: string) {
    await this.step('downloadTo', path);
    const file = this.server.files.get(path);
    if (file === undefined) throw new StubFtpError(550, 'No such file');
    await pipeline(Readable.from([Buffer.from(file.bytes)]), destination);
  }
  async uploadFrom(source: Readable, path: string) {
    await this.step('uploadFrom', path);
    // Bytes land as they arrive, as on a real server, so a stopped upload leaves a partial file.
    let bytes = new Uint8Array();
    this.server.files.set(path, { bytes });
    for await (const chunk of source) {
      bytes = new Uint8Array(Buffer.concat([bytes, chunk as Buffer]));
      this.server.files.set(path, { bytes });
    }
  }
  async rename(from: string, to: string) {
    await this.step('rename', `${from}->${to}`);
    const file = this.server.files.get(from);
    if (file === undefined) throw new StubFtpError(550, 'No such file');
    this.server.files.delete(from);
    this.server.files.set(to, file);
  }
  async remove(path: string) {
    await this.step('remove', path);
    if (!this.server.files.delete(path)) throw new StubFtpError(550, 'No such file');
  }
  close() {
    this.server.closed++;
    this.server.calls.push('close');
  }
}
