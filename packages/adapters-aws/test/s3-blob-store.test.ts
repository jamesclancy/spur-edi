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
import { retentionClassOf, retentionTagHeaders, S3BlobStore } from '../src/index.ts';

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

function storeWith(respond: (command: unknown) => unknown, retentionTags?: boolean) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as S3Client;
  const options = retentionTags === undefined ? {} : { retentionTags };
  return { store: new S3BlobStore({ client, bucket: 'b', ...options }), sent };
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

describe('S3BlobStore retention tags (WP-604)', () => {
  const CLASSES: [string, string | undefined][] = [
    ['t/a/in/2026/12/25/f1', 'payload'],
    ['t/a/proc/2026/12/25/f1/0.cdx', 'payload'],
    ['t/a/out/2026/12/25/as2/f1/order.edi', 'payload'],
    ['t/a/inbox/c1/u1', 'payload'],
    ['t/a/archive/c1/2026/12/order.edi', 'archive'],
    ['t/a/uploads/u1', 'staging'],
    ['t/a/config/7.json.zst', undefined],
    ['t/a/bundles/b1.zip', undefined],
    ['t/a/tests/m1/c1/input', undefined],
    ['elsewhere/in/x', undefined],
  ];

  it('REQ-BLOB-003 Q-703 AC7 put tags each key class with its spur-retention class', async () => {
    for (const [key, retention] of CLASSES) {
      expect(retentionClassOf(key), key).toBe(retention);
      const { store, sent } = storeWith(() => ({}), true);
      await store.put(key, BODY, meta);
      const input = (sent[0] as PutObjectCommand).input;
      if (retention === undefined) expect(input.Tagging, key).toBeUndefined();
      else expect(input.Tagging, key).toBe(`spur-retention=${retention}`);
    }
  });

  it('REQ-BLOB-002 Q-703 AC7 with retention tagging off no put carries a tag', async () => {
    for (const [key] of CLASSES) {
      for (const retentionTags of [undefined, false]) {
        const { store, sent } = storeWith(() => ({}), retentionTags);
        await store.put(key, BODY, meta);
        expect((sent[0] as PutObjectCommand).input.Tagging, key).toBeUndefined();
      }
    }
  });

  it('Q-073 Q-703 AC7 a presigned staged upload is signed with the staging tag header', async () => {
    const client = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
    const signedHeaders = async (store: S3BlobStore, key: string) => {
      const url = new URL(await store.presignPut(key, 60, { filename: 'a.edi' }));
      expect([...url.searchParams.keys()].some((k) => k.startsWith('x-amz-tagging'))).toBe(false);
      return url.searchParams.get('X-Amz-SignedHeaders');
    };
    const tagged = new S3BlobStore({ client, bucket: 'b', retentionTags: true });
    expect(await signedHeaders(tagged, 't/a/uploads/u1')).toBe(
      'host;x-amz-meta-filename;x-amz-tagging',
    );
    expect(retentionTagHeaders('t/a/uploads/u1')).toEqual({
      'x-amz-tagging': 'spur-retention=staging',
    });
    expect(await signedHeaders(tagged, 't/a/config/1.json.zst')).toBe('host;x-amz-meta-filename');
    const untagged = new S3BlobStore({ client, bucket: 'b' });
    expect(await signedHeaders(untagged, 't/a/uploads/u1')).toBe('host;x-amz-meta-filename');
  });
});
