import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { presignPutHeaders, SpurError } from '@spur/domain';
import type { BlobMeta, BlobRange, BlobRef, BlobStore, PresignPutMeta } from '@spur/ports';
import { z } from 'zod';
import { awsErrorInfo, awsFailure } from './aws-errors.ts';

// SPEC-Q-019: caller input that can never succeed on retry (bad key, metadata, hash, range or
// TTL) is CONFIG_INVALID, as the BlobStore contract suite pins.

const MAX_KEY_LENGTH = 1024;
const MAX_TTL_SECONDS = 7 * 86_400;
const USER_METADATA_PREFIX = 'x-amz-meta-';

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

const metaSchema = z.strictObject({
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  contentType: z.string().min(1),
  sha256: sha256Schema.optional(),
});

const presignMetaSchema = z.strictObject({
  filename: z.string().optional(),
  contentType: z.string().optional(),
});

/** User metadata `put` writes on every object (REQ-BLOB-002). */
const storedMetadataSchema = z.object({
  'tenant-id': z.string().min(1),
  'artifact-id': z.string().min(1),
  sha256: sha256Schema,
  size: z.string().regex(/^\d+$/).transform(Number),
});

/** Q-073 staging keys, `t/<tenantId>/uploads/...`: written by clients through a presigned PUT. */
const STAGED_UPLOAD = /^t\/[^/]+\/uploads\//;

function assertKey(key: string): void {
  const ok =
    key.length > 0 &&
    key.length <= MAX_KEY_LENGTH &&
    !key.includes('\\') &&
    !key.includes('\0') &&
    key.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
  if (!ok) throw new SpurError('CONFIG_INVALID', 'Invalid blob key', { details: { key } });
}

function assertTtl(ttlSeconds: number): void {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new SpurError('CONFIG_INVALID', 'Presign TTL must be 1 second to 7 days', {
      details: { ttlSeconds },
    });
  }
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new SpurError('CONFIG_INVALID', `Invalid ${what}: ${z.prettifyError(parsed.error)}`);
}

/** Collects the body and hashes it chunk by chunk. */
async function readBody(body: Readable | Uint8Array): Promise<{ bytes: Buffer; sha256: string }> {
  const hash = createHash('sha256');
  const chunks: Buffer[] = [];
  for await (const chunk of body instanceof Uint8Array ? [body] : body) {
    const bytes = Buffer.from(chunk as Uint8Array | string);
    hash.update(bytes);
    chunks.push(bytes);
  }
  return { bytes: Buffer.concat(chunks), sha256: hash.digest('hex') };
}

function outsideObject(key: string, range: BlobRange, size?: number): SpurError {
  return new SpurError('CONFIG_INVALID', 'Byte range outside the object', {
    details: { key, ...range, ...(size === undefined ? {} : { size }) },
  });
}

function corrupt(key: string, reason: string): SpurError {
  return new SpurError('INTERNAL', `Blob object failed verification: ${reason}`, {
    details: { key },
  });
}

/** Total object size from `bytes 0-9/1234`. */
const totalSize = (contentRange: string | undefined): number =>
  Number(/\/(\d+)$/.exec(contentRange ?? '')?.[1] ?? Number.NaN);

interface FetchedObject {
  bytes: Buffer;
  metadata: Record<string, string> | undefined;
  contentRange: string | undefined;
}

/** The object tag that selects a bucket lifecycle rule (Q-703). */
export const RETENTION_TAG = 'spur-retention';
export type RetentionClass = 'payload' | 'archive' | 'staging';

/** Retention class by the segment after `t/<tenantId>/` (section 7 object storage layout). */
const RETENTION_BY_SEGMENT: Readonly<Record<string, RetentionClass>> = {
  in: 'payload',
  proc: 'payload',
  out: 'payload',
  inbox: 'payload',
  archive: 'archive',
  uploads: 'staging',
};

/**
 * The retention class of a key, or undefined for keys that live as long as the configuration that
 * points at them (`config/`, `bundles/`, `tests/`) and any key outside the layout (Q-703).
 */
export function retentionClassOf(key: string): RetentionClass | undefined {
  const segment = /^t\/[^/]+\/([^/]+)\//.exec(key)?.[1];
  return segment === undefined ? undefined : RETENTION_BY_SEGMENT[segment];
}

/**
 * The tag header a presigned PUT to `key` is signed with when retention tagging is on, which the
 * uploader must send with the headers of `presignPutHeaders` (Q-703, Q-073).
 */
// SPEC-Q-716: the API's PresignedUpload.headers do not carry this header yet (WP-604b follow-up).
export function retentionTagHeaders(key: string): Record<string, string> {
  const retention = retentionClassOf(key);
  return retention === undefined ? {} : { 'x-amz-tagging': `${RETENTION_TAG}=${retention}` };
}

export interface S3BlobStoreOptions {
  client: S3Client;
  bucket: string;
  /**
   * Tags each object at `put`, and signs the tag into presigned PUTs, with its retention class
   * (Q-703). Off by default: the local stack has no lifecycle rules.
   */
  retentionTags?: boolean;
}

/**
 * BlobStore on S3 or an S3-compatible server. Bodies are held in memory: S3 takes the SHA-256
 * metadata before the body, and `get` must verify before it returns bytes. The 50 MB file cap
 * (section 4) and the 16 MB chunk cap (REQ-BLOB-004) bound them.
 */
export class S3BlobStore implements BlobStore {
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #retentionTags: boolean;

  constructor(options: S3BlobStoreOptions) {
    this.#client = options.client;
    this.#bucket = options.bucket;
    this.#retentionTags = options.retentionTags ?? false;
  }

  /** `Tagging` for a put or presigned PUT to `key`, when tagging is on and the key has a class. */
  #tagging(key: string): { Tagging?: string } {
    const header = this.#retentionTags ? retentionTagHeaders(key)['x-amz-tagging'] : undefined;
    return header === undefined ? {} : { Tagging: header };
  }

  async put(key: string, body: Readable | Uint8Array, meta: BlobMeta): Promise<BlobRef> {
    assertKey(key);
    const parsed = parseInput(metaSchema, meta, 'blob metadata');
    const { bytes, sha256 } = await readBody(body);
    if (parsed.sha256 !== undefined && parsed.sha256 !== sha256) {
      throw new SpurError('CONFIG_INVALID', 'Blob body does not match the given SHA-256', {
        details: { key },
      });
    }
    await this.#call('put', key, () =>
      this.#client.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          Body: bytes,
          ContentLength: bytes.length,
          ContentType: parsed.contentType,
          IfNoneMatch: '*',
          ...this.#tagging(key),
          Metadata: {
            'tenant-id': parsed.tenantId,
            'artifact-id': parsed.artifactId,
            sha256,
            size: String(bytes.length),
          },
        }),
      ),
    );
    return { key, size: bytes.length, sha256 };
  }

  /**
   * A full read verifies the SHA-256. A ranged read cannot hash bytes it does not fetch, so it
   * verifies the object's size against its metadata and returns exactly the range asked for.
   */
  async get(key: string, range?: BlobRange): Promise<Readable> {
    assertKey(key);
    return Readable.from([
      range === undefined ? await this.#getAll(key) : await this.#getRange(key, range),
    ]);
  }

  async #getAll(key: string): Promise<Buffer> {
    const { bytes, metadata } = await this.#call('get', key, () => this.#fetch(key));
    const stored = this.#stored(key, metadata);
    if (stored === undefined) return bytes;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== stored.size || sha256 !== stored.sha256) throw corrupt(key, 'SHA-256');
    return bytes;
  }

  async #getRange(key: string, range: BlobRange): Promise<Buffer> {
    const { offset, length } = range;
    const end = offset + length;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      !Number.isSafeInteger(end) ||
      offset < 0 ||
      length < 1
    ) {
      throw outsideObject(key, { offset, length });
    }
    let out: FetchedObject;
    try {
      out = await this.#fetch(key, `bytes=${offset}-${end - 1}`);
    } catch (error) {
      const { name, status } = awsErrorInfo(error);
      if (status !== 416 && name !== 'InvalidRange') throw this.#mapError('get', key, error);
      // The range starts past the end: the caller's mistake, unless the object was truncated.
      const size = await this.#verifiedSize(key);
      throw outsideObject(key, { offset, length }, size);
    }
    const total = totalSize(out.contentRange);
    const stored = this.#stored(key, out.metadata);
    if (stored !== undefined && stored.size !== total) throw corrupt(key, 'size');
    if (end > total) throw outsideObject(key, { offset, length }, total);
    if (out.bytes.length !== length) throw corrupt(key, 'short ranged read');
    return out.bytes;
  }

  async #fetch(key: string, range?: string): Promise<FetchedObject> {
    const out = await this.#client.send(
      new GetObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        ...(range === undefined ? {} : { Range: range }),
      }),
    );
    return {
      bytes: Buffer.from((await out.Body?.transformToByteArray()) ?? new Uint8Array()),
      metadata: out.Metadata,
      contentRange: out.ContentRange,
    };
  }

  async #verifiedSize(key: string): Promise<number> {
    const head = await this.#call('head', key, () =>
      this.#client.send(new HeadObjectCommand({ Bucket: this.#bucket, Key: key })),
    );
    const size = head.ContentLength ?? 0;
    const stored = this.#stored(key, head.Metadata);
    if (stored !== undefined && stored.size !== size) throw corrupt(key, 'size');
    return size;
  }

  /** The metadata `put` wrote; undefined for a client upload, which carries no hash. */
  #stored(key: string, metadata: Record<string, string> | undefined) {
    const parsed = storedMetadataSchema.safeParse(metadata ?? {});
    if (parsed.success) return parsed.data;
    // SPEC-Q-260: the client writes a staged upload itself, so it has no SHA-256 to verify.
    if (STAGED_UPLOAD.test(key) && metadata?.sha256 === undefined) return undefined;
    throw corrupt(key, 'metadata');
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    assertKey(key);
    assertTtl(ttlSeconds);
    return getSignedUrl(this.#client, new GetObjectCommand({ Bucket: this.#bucket, Key: key }), {
      expiresIn: ttlSeconds,
    });
  }

  /**
   * Signs exactly the `presignPutHeaders(meta)` headers, which the client must send (CR-025), and
   * with retention tagging on also `retentionTagHeaders(key)`.
   */
  async presignPut(key: string, ttlSeconds: number, meta?: PresignPutMeta): Promise<string> {
    assertKey(key);
    assertTtl(ttlSeconds);
    const headers = presignPutHeaders(
      parseInput(presignMetaSchema, meta ?? {}, 'presigned PUT metadata'),
    );
    const contentType = headers['content-type'];
    const metadata = Object.fromEntries(
      Object.entries(headers)
        .filter(([name]) => name.startsWith(USER_METADATA_PREFIX))
        .map(([name, value]) => [name.slice(USER_METADATA_PREFIX.length), value]),
    );
    const tagging = this.#tagging(key);
    const names = new Set(Object.keys(headers));
    if (tagging.Tagging !== undefined) names.add('x-amz-tagging');
    return getSignedUrl(
      this.#client,
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        ...(contentType === undefined ? {} : { ContentType: contentType }),
        Metadata: metadata,
        ...tagging,
      }),
      // By default the presigner leaves content-type unsigned and moves x-amz-* headers into the
      // query string, where the client would not have to send them.
      { expiresIn: ttlSeconds, signableHeaders: names, unhoistableHeaders: names },
    );
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    try {
      await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
    } catch (error) {
      const mapped = this.#mapError('delete', key, error);
      if (mapped.code !== 'NOT_FOUND') throw mapped;
    }
  }

  async #call<T>(operation: string, key: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw this.#mapError(operation, key, error);
    }
  }

  #mapError(operation: string, key: string, error: unknown): SpurError {
    const { name, status } = awsErrorInfo(error);
    if (name === 'NoSuchBucket') {
      return new SpurError('CONFIG_INVALID', 'The blob bucket does not exist', {
        details: { bucket: this.#bucket },
      });
    }
    if (status === 404) {
      return new SpurError('NOT_FOUND', 'Blob object not found', { details: { key } });
    }
    // 412: the key exists. 409: another conditional write to the key is in flight.
    if (operation === 'put' && (status === 412 || status === 409)) {
      return new SpurError('CONFLICT', 'Blob objects are written once (REQ-BLOB-001)', {
        details: { key },
      });
    }
    return awsFailure('S3', operation, error, { key });
  }
}
