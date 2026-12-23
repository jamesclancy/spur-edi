import { randomUUID } from 'node:crypto';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { presignPutHeaders } from '@spur/domain';
import type { BlobMeta, PresignPutMeta } from '@spur/ports';
import { type BlobStoreHarness, describeBlobStore, readAll } from '@spur/ports/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootstrapBucket,
  createLocalS3Client,
  parseLocalStackEnv,
  S3BlobStore,
} from '../../src/index.ts';
import { stackEnv } from './stack-env.ts';

// WP-313 AC1, AC3 and AC4 against the local S3 server pinned in docker/compose.yaml.

const env = parseLocalStackEnv(stackEnv());
const client = createLocalS3Client(env);
const TENANT = '0190a000-0000-7000-8000-000000000001';
const meta: BlobMeta = {
  tenantId: TENANT,
  artifactId: '0190a000-0000-7000-8000-0000000000a1',
  contentType: 'application/edi',
};
const bytes = (text: string) => new TextEncoder().encode(text);

const head = (bucket: string, key: string) =>
  client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));

/** Replaces an object behind the store's back, keeping its metadata. */
async function overwrite(bucket: string, key: string, body: Uint8Array): Promise<void> {
  const { Metadata } = await head(bucket, key);
  await client.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, Metadata: Metadata ?? {} }),
  );
}

/**
 * The suite reads an absolute `expires` parameter, which the memory and folder URLs carry; a
 * SigV4 URL says the same as X-Amz-Date plus X-Amz-Expires. This copy adds it for the suite only.
 * The tests below use the store's own URLs.
 */
class ContractS3BlobStore extends S3BlobStore {
  readonly signed = new Map<string, { url: string; meta: PresignPutMeta | undefined }>();

  override async presignGet(key: string, ttlSeconds: number): Promise<string> {
    return withExpires(await super.presignGet(key, ttlSeconds));
  }

  override async presignPut(key: string, ttlSeconds: number, meta?: PresignPutMeta) {
    const url = await super.presignPut(key, ttlSeconds, meta);
    this.signed.set(key, { url, meta });
    return withExpires(url);
  }
}

function withExpires(signed: string): string {
  const url = new URL(signed);
  const date = (url.searchParams.get('X-Amz-Date') ?? '').replace(
    /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,
    '$1-$2-$3T$4:$5:$6Z',
  );
  const expires = Date.parse(date) / 1000 + Number(url.searchParams.get('X-Amz-Expires'));
  url.searchParams.set('expires', String(expires));
  return url.href;
}

const signedHeaders = (url: string) =>
  (new URL(url).searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');

describeBlobStore(
  'S3BlobStore against the local S3 server',
  async (): Promise<BlobStoreHarness> => {
    const bucket = `c-${randomUUID()}`;
    await bootstrapBucket(client, bucket);
    const store = new ContractS3BlobStore({ client, bucket });
    return {
      store,
      // Changes the size too, which is what a ranged read can detect.
      tamper: async (key) => {
        const body = await readAll(await store.get(key));
        await overwrite(bucket, key, new Uint8Array([...body, 0]));
      },
      // Signed header values are not in the URL, so upload through it and read what S3 stored.
      presignedMeta: async (key) => {
        const signed = store.signed.get(key);
        if (signed === undefined || signedHeaders(signed.url).join() === 'host') return undefined;
        const response = await fetch(signed.url, {
          method: 'PUT',
          headers: presignPutHeaders(signed.meta),
          body: 'x',
        });
        expect(response.status).toBe(200);
        const stored = await head(bucket, key);
        return {
          filename: decodeURIComponent(stored.Metadata?.filename ?? ''),
          contentType: stored.ContentType ?? '',
        };
      },
    };
  },
);

afterAll(() => client.destroy());

describe('S3BlobStore against the local S3 server (WP-313)', () => {
  const bucket = env.SPUR_S3_BUCKET;
  const store = new S3BlobStore({ client, bucket });

  beforeAll(async () => {
    expect(await bootstrapBucket(client, bucket)).toBe(true);
    expect(await bootstrapBucket(client, bucket)).toBe(false);
  });

  it('REQ-BLOB-001 AC3 a second put is CONFLICT and keeps the first object', async () => {
    await store.put('t/a/in/once', bytes('first'), meta);
    await expect(store.put('t/a/in/once', bytes('second'), meta)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await readAll(await store.get('t/a/in/once'))).toEqual(bytes('first'));
  });

  it('REQ-BLOB-002 metadata carries tenant id, artifact id and SHA-256', async () => {
    const ref = await store.put('t/a/in/meta', bytes('body'), meta);
    expect(await head(bucket, 't/a/in/meta')).toMatchObject({
      ContentType: 'application/edi',
      Metadata: {
        'tenant-id': meta.tenantId,
        'artifact-id': meta.artifactId,
        sha256: ref.sha256,
        size: '4',
      },
    });
  });

  it('REQ-BLOB-004 AC3 a ranged read of a chunk record returns exactly those bytes', async () => {
    const records = Array.from({ length: 500 }, (_, i) => bytes(`record ${i};`.repeat(40)));
    const chunk = new Uint8Array(Buffer.concat(records));
    await store.put('t/a/proc/1.cdx', chunk, meta);
    let offset = 0;
    for (const [i, record] of records.entries()) {
      if (i === 0 || i === 250 || i === 499) {
        const read = await store.get('t/a/proc/1.cdx', { offset, length: record.length });
        expect(await readAll(read)).toEqual(record);
      }
      offset += record.length;
    }
    await expect(
      store.get('t/a/proc/1.cdx', { offset: chunk.length, length: 1 }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-BLOB-002 AC3 a corrupted object of the same size fails its full read', async () => {
    await store.put('t/a/in/corrupt', bytes('good'), meta);
    await overwrite(bucket, 't/a/in/corrupt', bytes('evil'));
    await expect(store.get('t/a/in/corrupt')).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('REQ-BLOB-002 AC3 a truncated object fails a ranged read past its end', async () => {
    await store.put('t/a/in/short', bytes('0123456789'), meta);
    await overwrite(bucket, 't/a/in/short', bytes('01'));
    await expect(store.get('t/a/in/short', { offset: 5, length: 2 })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });

  it('REQ-BLOB-002 an object without the store metadata fails outside the staging prefix', async () => {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: 't/a/in/raw', Body: 'x' }));
    await expect(store.get('t/a/in/raw')).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('REQ-BLOB-001 a presigned GET serves the object', async () => {
    await store.put('t/a/in/get me', bytes('hello'), meta);
    const response = await fetch(await store.presignGet('t/a/in/get me', 60));
    expect(await response.text()).toBe('hello');
  });

  it('Q-200 CR-025 AC4 a presigned PUT only accepts the presignPutHeaders headers', async () => {
    const key = `t/${TENANT}/uploads/inbound/${randomUUID()}`;
    const upload = { filename: 'Bestellung 100% März.edi', contentType: 'application/edi' };
    const url = await store.presignPut(key, 60, upload);
    const headers = presignPutHeaders(upload);
    const put = (h: Record<string, string>) =>
      fetch(url, { method: 'PUT', headers: h, body: bytes('UNB') });

    const { 'x-amz-meta-filename': filename, 'content-type': contentType, ...rest } = headers;
    expect(rest).toEqual({});
    const refused: Record<string, string>[] = [
      {},
      { 'content-type': contentType ?? '' },
      { 'x-amz-meta-filename': filename ?? '' },
      { ...headers, 'x-amz-meta-filename': 'other.edi' },
      { ...headers, 'content-type': 'text/plain' },
    ];
    for (const h of refused) expect((await put(h)).status).toBe(403);
    await expect(store.get(key)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect((await put(headers)).status).toBe(200);
    expect((await head(bucket, key)).Metadata).toEqual({
      filename: 'Bestellung%20100%25%20M%C3%A4rz.edi',
    });
    // Q-260: the client's upload has no SHA-256 metadata and is still readable.
    expect(await readAll(await store.get(key))).toEqual(bytes('UNB'));
    expect(await readAll(await store.get(key, { offset: 1, length: 2 }))).toEqual(bytes('NB'));
  });
});
