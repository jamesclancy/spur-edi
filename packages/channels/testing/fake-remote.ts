import type { Readable } from 'node:stream';
import type { Clock } from '@spur/ports';
import { ChannelFailure } from '../src/errors.ts';
import type { Secrets } from '../src/types.ts';

/** Failure the fake remote shows on every connection until cleared. */
export type FakeFailure = 'auth' | 'unreachable' | 'timeout' | 'reject' | null;

export interface FakeRemoteOptions {
  clock: Clock;
  /** Password the remote accepts. */
  password?: string;
  latencyMs?: number;
  /** How latency passes; tests advance a TestClock here. Default: a real timer. */
  delay?: (ms: number) => Promise<void>;
}

export interface FakeFile {
  bytes: Uint8Array;
  modifiedAt: Date;
}

/** One operation in the remote's log, in order. */
export type FakeOperation =
  | { op: 'write'; path: string }
  | { op: 'rename'; from: string; to: string }
  | { op: 'delete'; path: string };

const dirname = (path: string): string => {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
};

export const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

export const joinPath = (dir: string, name: string): string =>
  dir === '' ? name : `${dir.replace(/\/+$/, '')}/${name}`;

/** In-memory file server for channel tests: files by path, settable latency and failures. */
export class FakeRemote {
  readonly files = new Map<string, FakeFile>();
  readonly log: FakeOperation[] = [];
  failure: FakeFailure = null;
  password: string;
  latencyMs: number;
  connections = 0;
  readonly #clock: Clock;
  readonly #delay: (ms: number) => Promise<void>;

  constructor(options: FakeRemoteOptions) {
    this.#clock = options.clock;
    this.password = options.password ?? 'fake-password';
    this.latencyMs = options.latencyMs ?? 0;
    this.#delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Opens a connection: latency, then the configured failure or the password check. */
  async connect(secrets: Secrets): Promise<void> {
    this.connections++;
    if (this.failure === 'timeout') return new Promise<void>(() => {});
    if (this.latencyMs > 0) await this.#delay(this.latencyMs);
    if (this.failure === 'unreachable') {
      throw Object.assign(new Error('connect ECONNREFUSED fake.invalid:22'), {
        code: 'ECONNREFUSED',
      });
    }
    if (this.failure === 'auth' || secrets.password !== this.password) {
      throw new ChannelFailure('auth', 'fake remote refused the password');
    }
  }

  put(path: string, bytes: Uint8Array, modifiedAt: Date = this.#clock.now()): void {
    this.files.set(path, { bytes: Uint8Array.from(bytes), modifiedAt });
  }

  /** Writes through the protocol: logged, and refused when the failure is `reject`. */
  write(path: string, bytes: Uint8Array): void {
    if (this.failure === 'reject') throw new ChannelFailure('rejected', 'fake remote refused');
    this.log.push({ op: 'write', path });
    this.put(path, bytes);
  }

  append(path: string, bytes: Uint8Array): void {
    const current = this.files.get(path)?.bytes ?? new Uint8Array();
    const next = new Uint8Array(current.length + bytes.length);
    next.set(current, 0);
    next.set(bytes, current.length);
    this.put(path, next);
  }

  read(path: string): Uint8Array | undefined {
    const file = this.files.get(path);
    return file === undefined ? undefined : Uint8Array.from(file.bytes);
  }

  rename(from: string, to: string): void {
    const file = this.files.get(from);
    if (file === undefined) throw new ChannelFailure('rejected', 'fake remote: no such file');
    this.files.delete(from);
    this.files.set(to, file);
    this.log.push({ op: 'rename', from, to });
  }

  remove(path: string): void {
    this.files.delete(path);
    this.log.push({ op: 'delete', path });
  }

  /** Paths of the files directly inside `dir`, sorted. */
  list(dir: string): string[] {
    return [...this.files.keys()].filter((p) => dirname(p) === dir).sort();
  }
}

/** Reads a stream into one byte array. */
export async function readAll(stream: Readable): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array));
  }
  return new Uint8Array(Buffer.concat(chunks));
}
