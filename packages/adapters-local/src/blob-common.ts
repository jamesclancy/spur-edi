import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { SpurError } from '@spur/domain';
import type { BlobMeta, BlobRef, Clock, PresignPutMeta } from '@spur/ports';
import { z } from 'zod';

const SHA256 = /^[0-9a-f]{64}$/;

// SPEC-Q-019: caller input that can never succeed on retry (bad key, metadata, hash,
// range or TTL) uses the non-retryable CONFIG_INVALID until the catalogue has an
// input code. INTERNAL stays for real faults, such as a failed SHA-256 check on read.

const metaSchema = z.strictObject({
  tenantId: z.string().min(1),
  artifactId: z.string().min(1),
  contentType: z.string().min(1),
  sha256: z.string().regex(SHA256).optional(),
});

/** What a local store keeps next to the bytes (REQ-BLOB-002). */
export interface StoredMeta {
  tenantId: string;
  artifactId: string;
  contentType: string;
  sha256: string;
  size: number;
}

export const storedMetaSchema = z.strictObject({
  tenantId: z.string(),
  artifactId: z.string(),
  contentType: z.string(),
  sha256: z.string().regex(SHA256),
  size: z.int().nonnegative(),
});

/** Keys are relative, slash-separated paths with no empty, `.` or `..` segments. */
export function assertKey(key: string): void {
  const segments = key.split('/');
  const ok =
    key.length > 0 &&
    key.length <= 1024 &&
    !key.includes('\\') &&
    !key.includes('\0') &&
    segments.every((s) => s !== '' && s !== '.' && s !== '..');
  if (!ok) throw new SpurError('CONFIG_INVALID', 'Invalid blob key', { details: { key } });
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export async function toBytes(body: Readable | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return new Uint8Array(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Validates the meta, hashes the body and checks a caller-supplied hash. */
export async function prepare(
  key: string,
  body: Readable | Uint8Array,
  meta: BlobMeta,
): Promise<{ bytes: Uint8Array; stored: StoredMeta; ref: BlobRef }> {
  assertKey(key);
  const parsed = metaSchema.safeParse(meta);
  if (!parsed.success) {
    throw new SpurError(
      'CONFIG_INVALID',
      `Invalid blob metadata: ${z.prettifyError(parsed.error)}`,
    );
  }
  const bytes = await toBytes(body);
  const sha256 = sha256Hex(bytes);
  if (parsed.data.sha256 !== undefined && parsed.data.sha256 !== sha256) {
    throw new SpurError('CONFIG_INVALID', 'Blob body does not match the given SHA-256', {
      details: { key },
    });
  }
  const stored: StoredMeta = { ...parsed.data, sha256, size: bytes.length };
  return { bytes, stored, ref: { key, size: bytes.length, sha256 } };
}

export function conflict(key: string): SpurError {
  return new SpurError('CONFLICT', 'Blob objects are written once (REQ-BLOB-001)', {
    details: { key },
  });
}

export function notFound(key: string): SpurError {
  return new SpurError('NOT_FOUND', 'Blob object not found', { details: { key } });
}

/** Verifies the hash (REQ-BLOB-002), then returns the whole object or the requested range. */
export function readVerified(
  key: string,
  bytes: Uint8Array,
  stored: StoredMeta,
  range?: { offset: number; length: number },
): Readable {
  if (bytes.length !== stored.size || sha256Hex(bytes) !== stored.sha256) {
    throw new SpurError('INTERNAL', 'Blob object failed SHA-256 verification', {
      details: { key },
    });
  }
  if (range === undefined) return Readable.from([Buffer.from(bytes)]);
  const { offset, length } = range;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 1 ||
    offset + length > bytes.length
  ) {
    throw new SpurError('CONFIG_INVALID', 'Byte range outside the object', {
      details: { key, offset, length, size: bytes.length },
    });
  }
  return Readable.from([Buffer.from(bytes.subarray(offset, offset + length))]);
}

/** A URL naming the key, operation and expiry; later work packages serve it. */
export function presign(
  baseUrl: string,
  clock: Clock,
  op: 'get' | 'put',
  key: string,
  ttlSeconds: number,
): string {
  assertKey(key);
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 7 * 86_400) {
    throw new SpurError('CONFIG_INVALID', 'Presign TTL must be 1 second to 7 days', {
      details: { ttlSeconds },
    });
  }
  const expires = Math.floor(clock.now().getTime() / 1000) + ttlSeconds;
  const path = key.split('/').map(encodeURIComponent).join('/');
  return `${baseUrl.replace(/\/$/, '')}/${path}?op=${op}&expires=${expires}`;
}

/** Metadata of a presigned PUT (CR-025), as passed in and as the folder sidecar stores it. */
export const presignPutMetaSchema = z.strictObject({
  filename: z.string().optional(),
  contentType: z.string().optional(),
});

/** Validates the metadata of a presigned PUT (CR-025); undefined stays undefined. */
export function parsePresignPutMeta(meta: PresignPutMeta | undefined): PresignPutMeta | undefined {
  if (meta === undefined) return undefined;
  const parsed = presignPutMetaSchema.safeParse(meta);
  if (!parsed.success) {
    throw new SpurError(
      'CONFIG_INVALID',
      `Invalid presigned PUT metadata: ${z.prettifyError(parsed.error)}`,
    );
  }
  const { filename, contentType } = parsed.data;
  return {
    ...(filename !== undefined ? { filename } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
  };
}
