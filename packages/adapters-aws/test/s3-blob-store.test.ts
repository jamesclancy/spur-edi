import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  type GetObjectCommand,
  HeadObjectCommand,
  type PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { BlobMeta } from '@spur/ports';
import { readAll } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { S3BlobStore } from '../src/index.ts';

// Error mapping and request shape with a mocked client; the behaviour against a real server is
// in test/int/s3-blob-store.int.test.ts.

const meta: BlobMeta = { tenantId: 't1', artifactId: 'a1', contentType: 'application/edi' };
const BODY = new TextEncoder().encode('0123456789');
const SHA = createHash('sha256').update(BODY).digest('hex');
const stored = { 'tenant-id': 't1', 'artifact-id': 'a1', sha256: SHA, size: '10' };
const KEY = 't/a/in/1';

const awsError = (name: string, status?: number) =>
  Object.assign(new Error('echoes the request'), {
    name,
    $metadata: status === undefined ? {} : { httpStatusCode: status },
  });

const object = (body: Uint8Array, extra: Record<string, unknown> = {}) => ({
  Body: { transformToByteArray: async () => body },
  Metadata: stored,
  ...extra,
});

function storeWith(respond: (command: unknown) => unknown) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as S3Client;
  return { store: new S3BlobStore({ client, bucket: 'b' }), sent };
}

describe('S3BlobStore requests and error mapping', () => {
  it('REQ-BLOB-001 REQ-BLOB-002 put is conditional on absence and stores the streamed hash', async () => {
    const { store, sent } = storeWith(() => ({}));
    const ref = await store.put(KEY, Readable.from([BODY.slice(0, 4), BODY.slice(4)]), meta);
    expect(ref).toEqual({ key: KEY, size: 10, sha256: SHA });
    expect((sent[0] as PutObjectCommand).input).toMatchObject({
      Bucket: 'b',
      Key: KEY,
      IfNoneMatch: '*',
      ContentLength: 10,
      ContentType: 'application/edi',
      Metadata: stored,
    });
  });

  it.each([
    [awsError('PreconditionFailed', 412), 'CONFLICT'],
    [awsError('ConditionalRequestConflict', 409), 'CONFLICT'],
    [awsError('NoSuchBucket', 404), 'CONFIG_INVALID'],
    [awsError('SlowDown', 503), 'INTERNAL'],
  ])('REQ-BLOB-001 put maps %s to %s', async (error, code) => {
    const { store } = storeWith(() => error);
    await expect(store.put(KEY, BODY, meta)).rejects.toMatchObject({ name: 'SpurError', code });
  });

  it('REQ-CON-008 a failure names the operation and error, never the SDK message', async () => {
    const { store } = storeWith(() => Object.assign(new Error('secret'), { code: 'ECONNREFUSED' }));
    await expect(store.get(KEY)).rejects.toMatchObject({
      code: 'INTERNAL',
      message: 'S3 get failed: ECONNREFUSED',
    });
  });

  it('REQ-BLOB-002 invalid metadata, keys and TTLs never reach S3', async () => {
    const { store, sent } = storeWith(() => ({}));
    const invalid = { code: 'CONFIG_INVALID' };
    await expect(store.put(KEY, BODY, { ...meta, tenantId: '' })).rejects.toMatchObject(invalid);
    await expect(store.get('a//b')).rejects.toMatchObject(invalid);
    await expect(store.get(KEY, { offset: 0.5, length: 1 })).rejects.toMatchObject(invalid);
    await expect(store.presignPut(KEY, 604_801)).rejects.toMatchObject(invalid);
    expect(sent).toEqual([]);
  });

  it('REQ-BLOB-002 a full read verifies the hash', async () => {
    expect(await readAll(await storeWith(() => object(BODY)).store.get(KEY))).toEqual(BODY);
    const flipped = new TextEncoder().encode('0123456780');
    await expect(storeWith(() => object(flipped)).store.get(KEY)).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });

  it('REQ-BLOB-004 a ranged read asks for the range and checks it against the object', async () => {
    const ranged = (body: Uint8Array, total: number) =>
      storeWith(() => object(body, { ContentRange: `bytes 2-4/${total}` }));
    const range = { offset: 2, length: 3 };
    const good = ranged(BODY.slice(2, 5), 10);
    expect(await readAll(await good.store.get(KEY, range))).toEqual(BODY.slice(2, 5));
    expect((good.sent[0] as GetObjectCommand).input.Range).toBe('bytes=2-4');
    // The object is not the size its metadata says, or the body came back short.
    await expect(ranged(BODY.slice(2, 5), 11).store.get(KEY, range)).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    await expect(ranged(BODY.slice(2, 4), 10).store.get(KEY, range)).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    await expect(
      ranged(BODY.slice(8), 10).store.get(KEY, { offset: 8, length: 5 }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-BLOB-004 a range past the end is the caller error unless the object was truncated', async () => {
    const past = (size: number) =>
      storeWith((command) =>
        command instanceof HeadObjectCommand
          ? { ContentLength: size, Metadata: stored }
          : awsError('InvalidRange', 416),
      ).store.get(KEY, { offset: 10, length: 1 });
    await expect(past(10)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(past(3)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(
      storeWith(() => awsError('NoSuchKey', 404)).store.get(KEY, { offset: 0, length: 1 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('REQ-API-005 Q-260 only a staged upload may lack the SHA-256 metadata', async () => {
    const { store } = storeWith(() => object(BODY, { Metadata: { filename: 'a.edi' } }));
    expect(await readAll(await store.get('t/a/uploads/inbound/1'))).toEqual(BODY);
    await expect(store.get(KEY)).rejects.toMatchObject({ code: 'INTERNAL' });
    const partial = storeWith(() => object(BODY, { Metadata: { sha256: SHA } }));
    await expect(partial.store.get('t/a/uploads/inbound/1')).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });

  it('REQ-BLOB-001 delete ignores a missing key and reports other failures', async () => {
    const { store, sent } = storeWith(() => awsError('NoSuchKey', 404));
    await store.delete(KEY);
    expect(sent[0]).toBeInstanceOf(DeleteObjectCommand);
    await expect(
      storeWith(() => awsError('InternalError', 500)).store.delete(KEY),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('Q-200 CR-025 AC4 presignPut signs exactly the presignPutHeaders headers', async () => {
    const client = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
    const store = new S3BlobStore({ client, bucket: 'b' });
    const signed = async (...args: Parameters<S3BlobStore['presignPut']>) =>
      new URL(await store.presignPut(...args)).searchParams;
    const params = await signed(KEY, 60, { filename: 'a b.edi', contentType: 'text/plain' });
    expect(params.get('X-Amz-SignedHeaders')).toBe('content-type;host;x-amz-meta-filename');
    expect(params.get('X-Amz-Expires')).toBe('60');
    expect([...params.keys()].some((k) => k.startsWith('x-amz-meta'))).toBe(false);
    expect((await signed(KEY, 60)).get('X-Amz-SignedHeaders')).toBe('host');
    await expect(
      store.presignPut(KEY, 60, { filename: 1 } as unknown as { filename: string }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
