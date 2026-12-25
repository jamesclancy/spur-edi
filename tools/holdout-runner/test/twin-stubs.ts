import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AccessOptions } from 'basic-ftp';
import type { FtpTwinClient, FtpTwinClientFactory } from '../src/local/twins/ftp.ts';
import {
  hostKeyFingerprint,
  type SftpTwinClient,
  type SftpTwinClientFactory,
  type SftpTwinConnectOptions,
} from '../src/local/twins/sftp.ts';

const HOME = '/home/spur';

/** A remote path made absolute against the account's home, without `.`, `..` or a final `/`. */
export function abs(path: string): string {
  const parts: string[] = [];
  for (const part of (path.startsWith('/') ? path : `${HOME}/${path}`).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

const parent = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/';

/**
 * The state of one in-memory file server shared by every stub client of a test: files by
 * absolute path, folders, what was logged in with and every read, so tests can check that a
 * temporary name is never read and that no credential follows a refused host key.
 */
export class MemoryRemote {
  readonly files = new Map<string, Buffer>();
  readonly dirs = new Set<string>(['/', '/home', HOME]);
  readonly logins: { user: string; secret: string | undefined }[] = [];
  readonly reads: string[] = [];
  readonly ops: string[] = [];
  readonly hostKey: Buffer;
  password = 'twin-pass';
  /** Operations that fail, by name; `connect` fails before the host key is offered. */
  readonly failures = new Map<string, Error>();
  /** Runs after a file lands under its final name (the stack's reaction to a drop). */
  onLanded?: (path: string) => void;
  connected = 0;
  ended = 0;

  constructor(hostKey = 'memory-twin-host-key') {
    this.hostKey = Buffer.from(hostKey);
  }

  get fingerprint(): string {
    return `SHA256:${hostKeyFingerprint(this.hostKey)}`;
  }

  step(op: string, path = ''): void {
    this.ops.push(path === '' ? op : `${op} ${path}`);
    const failure = this.failures.get(op);
    if (failure !== undefined) throw failure;
  }

  mkdirs(path: string): void {
    for (let p = abs(path); !this.dirs.has(p); p = parent(p)) this.dirs.add(p);
  }

  write(path: string, bytes: string | Buffer): void {
    this.mkdirs(parent(abs(path)));
    this.files.set(abs(path), Buffer.from(bytes));
  }

  entries(path: string): { name: string; isFile: boolean }[] {
    const dir = abs(path);
    const under = (p: string) => parent(p) === dir && p !== dir;
    const name = (p: string) => p.slice(p.lastIndexOf('/') + 1);
    return [
      ...[...this.files.keys()].filter(under).map((p) => ({ name: name(p), isFile: true })),
      ...[...this.dirs].filter(under).map((p) => ({ name: name(p), isFile: false })),
    ];
  }

  rename(from: string, to: string): void {
    const bytes = this.files.get(abs(from));
    if (bytes === undefined) throw Object.assign(new Error(`No such file ${from}`), { code: 2 });
    this.files.delete(abs(from));
    this.files.set(abs(to), bytes);
    this.onLanded?.(abs(to));
  }

  read(path: string): Buffer {
    this.reads.push(abs(path));
    const bytes = this.files.get(abs(path));
    if (bytes === undefined) throw Object.assign(new Error(`No such file ${path}`), { code: 2 });
    return bytes;
  }

  remove(path: string): void {
    if (!this.files.delete(abs(path))) throw new Error(`No such file ${path}`);
  }

  /** Removes a folder and everything under it (WP-314g). */
  removeTree(path: string): void {
    const dir = abs(path);
    if (!this.dirs.has(dir)) throw Object.assign(new Error(`No such folder ${path}`), { code: 2 });
    const inside = (p: string) => p === dir || p.startsWith(`${dir}/`);
    for (const p of [...this.files.keys()]) if (inside(p)) this.files.delete(p);
    for (const p of [...this.dirs]) if (inside(p)) this.dirs.delete(p);
  }
}

/** ssh2-sftp-client over a MemoryRemote: host key first, then the login, as an SSH server. */
export function memorySftp(remote: MemoryRemote): SftpTwinClientFactory {
  return (): SftpTwinClient => ({
    async connect(options: SftpTwinConnectOptions) {
      remote.step('connect', `${options.host}:${options.port}`);
      if (!options.hostVerifier(remote.hostKey)) {
        throw new Error('Handshake failed: host verification failed');
      }
      remote.logins.push({
        user: options.username,
        secret: options.password ?? options.privateKey,
      });
      if (options.password !== remote.password && options.privateKey === undefined) {
        throw new Error('All configured authentication methods failed');
      }
      remote.connected++;
    },
    async exists(path) {
      remote.step('exists', path);
      if (remote.dirs.has(abs(path))) return 'd';
      return remote.files.has(abs(path)) ? '-' : false;
    },
    async mkdir(path) {
      remote.step('mkdir', path);
      remote.mkdirs(path);
    },
    async list(path) {
      remote.step('list', path);
      return remote.entries(path).map((e) => ({ name: e.name, type: e.isFile ? '-' : 'd' }));
    },
    async put(input, path) {
      remote.step('put', path);
      remote.write(path, input);
    },
    async rename(from, to) {
      remote.step('rename', `${from} ${to}`);
      remote.rename(from, to);
    },
    async get(path) {
      remote.step('get', path);
      return remote.read(path);
    },
    async delete(path) {
      remote.step('delete', path);
      remote.remove(path);
    },
    async rmdir(path) {
      remote.step('rmdir', path);
      remote.removeTree(path);
    },
    async end() {
      remote.ended++;
      return true;
    },
  });
}

/** An FTP reply error, shaped like basic-ftp's FTPError. */
export const ftpReply = (code: number): Error =>
  Object.assign(new Error(`FTP ${code}`), { name: 'FTPError', code });

/** basic-ftp's Client over a MemoryRemote; records the access options of each session. */
export function memoryFtp(remote: MemoryRemote): {
  factory: FtpTwinClientFactory;
  sessions: AccessOptions[];
} {
  const sessions: AccessOptions[] = [];
  const factory: FtpTwinClientFactory = (): FtpTwinClient => {
    let cwd = HOME;
    const at = (path: string) => (path.startsWith('/') ? path : `${cwd}/${path}`);
    return {
      async access(options) {
        sessions.push(options);
        remote.step('connect', `${options.host}:${options.port}`);
        remote.logins.push({ user: options.user ?? '', secret: options.password });
        if (options.password !== remote.password) throw ftpReply(530);
        remote.connected++;
      },
      async pwd() {
        return cwd;
      },
      async cd(path) {
        remote.step('cd', path);
        if (!remote.dirs.has(abs(at(path)))) throw ftpReply(550);
        cwd = abs(at(path));
      },
      async ensureDir(path) {
        remote.step('ensureDir', path);
        if (remote.files.has(abs(at(path)))) throw ftpReply(550);
        remote.mkdirs(at(path));
        cwd = abs(at(path));
      },
      async list(path) {
        remote.step('list', path);
        return remote.entries(at(path));
      },
      async uploadFrom(source: Readable, path) {
        remote.step('put', path);
        const chunks: Buffer[] = [];
        for await (const chunk of source) chunks.push(chunk as Buffer);
        remote.write(at(path), Buffer.concat(chunks));
      },
      async downloadTo(destination: Writable, path) {
        remote.step('get', path);
        await pipeline(Readable.from([remote.read(at(path))]), destination);
      },
      async rename(from, to) {
        remote.step('rename', `${from} ${to}`);
        remote.rename(at(from), at(to));
      },
      async remove(path) {
        remote.step('delete', path);
        remote.remove(at(path));
      },
      async removeDir(path) {
        remote.step('removeDir', path);
        if (!remote.dirs.has(abs(at(path)))) throw ftpReply(550);
        remote.removeTree(at(path));
      },
      close() {
        remote.ended++;
      },
    };
  };
  return { factory, sessions };
}

/**
 * One send as the WP-407 AS2 stub records it: `<root>/outbox/<connectorId>/<transferId>/` with the
 * sent file and, once it is complete, `manifest.json`.
 */
export async function stubSend(
  root: string,
  connectorId: string,
  transferId: string,
  filename: string,
  body: string,
  options: { manifest?: boolean } = {},
): Promise<void> {
  const folder = join(root, 'outbox', connectorId, transferId);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, filename), body);
  if (options.manifest === false) return;
  await writeFile(
    join(folder, 'manifest.json'),
    JSON.stringify({ transferId, connectorId, filename, size: body.length, mdn: 'positive' }),
  );
}
