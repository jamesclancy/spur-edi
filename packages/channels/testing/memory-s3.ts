import { Readable } from 'node:stream';
import { SpurError } from '@spur/domain';
import type { Clock } from '@spur/ports';
import { ChannelFailure } from '../src/errors.ts';
import type {
  S3ChannelClient,
  S3ClientConfig,
  S3ClientFactory,
  S3ObjectInfo,
} from '../src/s3/client.ts';
import { readAll } from './fake-remote.ts';

interface MemoryObject {
  bytes: Uint8Array;
  lastModified: Date;
}

/** One client call, as the memory S3 server saw it, for tests that check the order of writes. */
export type MemoryS3Operation =
  | { op: 'put'; key: string }
  | { op: 'copy'; from: string; to: string }
  | { op: 'delete'; key: string }
  | { op: 'get'; key: string };

export interface MemoryS3Options {
  clock: Clock;
  /** Credentials the server accepts; requests signed with others fail with `auth`. */
  accessKeyId?: string;
  secretAccessKey?: string;
}

/**
 * In-memory S3 server for `s3` channel unit tests. Endpoints containing `unreachable` fail
 * with a connect failure. Objects keep second-resolution modified times, as S3 does.
 */
export class MemoryS3Server {
  readonly buckets = new Map<string, Map<string, MemoryObject>>();
  readonly log: MemoryS3Operation[] = [];
  readonly configs: S3ClientConfig[] = [];
  /** Requests received from clients, reads and refused ones included. */
  requests = 0;
  private readonly options: MemoryS3Options;

  constructor(options: MemoryS3Options) {
    this.options = options;
  }

  createBucket(name: string): void {
    if (!this.buckets.has(name)) this.buckets.set(name, new Map());
  }

  /** Writes an object directly, outside any client. */
  putObject(bucket: string, key: string, bytes: Uint8Array): void {
    this.bucket(bucket).set(key, { bytes: Uint8Array.from(bytes), lastModified: this.now() });
  }

  readObject(bucket: string, key: string): Uint8Array | undefined {
    return this.buckets.get(bucket)?.get(key)?.bytes;
  }

  keys(bucket: string): string[] {
    return [...(this.buckets.get(bucket)?.keys() ?? [])].sort();
  }

  /** A client factory over this server. */
  get factory(): S3ClientFactory {
    return (config) => this.client(config);
  }

  private now(): Date {
    const ms = this.options.clock.now().getTime();
    return new Date(ms - (ms % 1000));
  }

  private bucket(name: string): Map<string, MemoryObject> {
    const bucket = this.buckets.get(name);
    if (bucket === undefined) {
      throw new SpurError('CONFIG_INVALID', 'The bucket does not exist', { details: { name } });
    }
    return bucket;
  }

  /** Every client call starts here. */
  private authorize(config: S3ClientConfig): void {
    this.requests++;
    if (config.endpoint?.includes('unreachable')) throw new ChannelFailure('connect');
    const { accessKeyId, secretAccessKey } = this.options;
    if (accessKeyId === undefined) return;
    if (
      config.credentials?.accessKeyId !== accessKeyId ||
      config.credentials.secretAccessKey !== secretAccessKey
    ) {
      throw new ChannelFailure('auth');
    }
  }

  private client(config: S3ClientConfig): S3ChannelClient {
    this.configs.push(config);
    const info = (key: string, o: MemoryObject): S3ObjectInfo => ({
      key,
      size: o.bytes.length,
      lastModified: o.lastModified,
    });
    return {
      list: async (bucket, prefix, limit) => {
        this.authorize(config);
        const found = [...this.bucket(bucket).entries()]
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .filter(([k]) => k !== prefix)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, o]) => info(k, o));
        return limit === undefined ? found : found.slice(0, limit);
      },
      get: async (bucket, key) => {
        this.authorize(config);
        const o = this.bucket(bucket).get(key);
        if (o === undefined) throw new SpurError('NOT_FOUND', 'No such key');
        this.log.push({ op: 'get', key });
        return Readable.from([Buffer.from(o.bytes)]);
      },
      put: async (bucket, key, body, size) => {
        this.authorize(config);
        const bytes = await readAll(body);
        if (bytes.length !== size) throw new ChannelFailure('rejected');
        this.bucket(bucket).set(key, { bytes, lastModified: this.now() });
        this.log.push({ op: 'put', key });
      },
      copy: async (bucket, from, to) => {
        this.authorize(config);
        const b = this.bucket(bucket);
        const o = b.get(from);
        if (o === undefined) throw new SpurError('NOT_FOUND', 'No such key');
        b.set(to, { bytes: o.bytes, lastModified: this.now() });
        this.log.push({ op: 'copy', from, to });
      },
      delete: async (bucket, key) => {
        this.authorize(config);
        this.bucket(bucket).delete(key);
        this.log.push({ op: 'delete', key });
      },
      head: async (bucket, key) => {
        this.authorize(config);
        const o = this.bucket(bucket).get(key);
        return o === undefined ? undefined : info(key, o);
      },
      headBucket: async (bucket) => {
        this.authorize(config);
        this.bucket(bucket);
      },
    };
  }
}

/**
 * Turns a log of S3 client calls into the contract suite's `write:` and `rename:` operations,
 * with keys relative to `prefix`: a put is a write, and a copy followed by a delete of its source
 * is a rename.
 */
export function s3OperationsAsRenames(log: readonly MemoryS3Operation[], prefix: string): string[] {
  const rel = (key: string) => (key.startsWith(prefix) ? key.slice(prefix.length) : key);
  const ops: string[] = [];
  log.forEach((op, i) => {
    if (op.op === 'put') ops.push(`write:${rel(op.key)}`);
    if (op.op === 'copy') {
      const next = log[i + 1];
      if (next?.op === 'delete' && next.key === op.from) {
        ops.push(`rename:${rel(op.from)}->${rel(op.to)}`);
      } else ops.push(`copy:${rel(op.from)}->${rel(op.to)}`);
    }
  });
  return ops;
}

/** Wraps a client factory so that every successful write, copy and delete lands in `log`. */
export function recordS3Operations(
  factory: S3ClientFactory,
  log: MemoryS3Operation[],
): S3ClientFactory {
  return (config) => {
    const client = factory(config);
    // Explicit delegation: a class instance's methods live on its prototype, not its own keys.
    return {
      list: (bucket, prefix, limit) => client.list(bucket, prefix, limit),
      get: (bucket, key) => client.get(bucket, key),
      head: (bucket, key) => client.head(bucket, key),
      headBucket: (bucket) => client.headBucket(bucket),
      put: async (bucket, key, body, size) => {
        await client.put(bucket, key, body, size);
        log.push({ op: 'put', key });
      },
      copy: async (bucket, from, to) => {
        await client.copy(bucket, from, to);
        log.push({ op: 'copy', from, to });
      },
      delete: async (bucket, key) => {
        await client.delete(bucket, key);
        log.push({ op: 'delete', key });
      },
    };
  };
}
