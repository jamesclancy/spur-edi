import { HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { presignPutHeaders } from '@spur/domain';
import type { PresignPutMeta } from '@spur/ports';
import { type BlobStoreHarness, readAll } from '@spur/ports/contract';
import { expect } from 'vitest';
import { S3BlobStore } from '../src/index.ts';

// The BlobStore contract harness for an S3 bucket, shared by the local S3 server run (test:int)
// and the real-account run (test:aws, Q-690).

export const headObject = (client: S3Client, bucket: string, key: string) =>
  client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));

/** Replaces an object behind the store's back, keeping its metadata. */
export async function overwriteObject(
  client: S3Client,
  bucket: string,
  key: string,
  body: Uint8Array,
): Promise<void> {
  const { Metadata } = await headObject(client, bucket, key);
  await client.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, Metadata: Metadata ?? {} }),
  );
}

/**
 * The suite reads an absolute `expires` parameter, which the memory and folder URLs carry; a
 * SigV4 URL says the same as X-Amz-Date plus X-Amz-Expires. This copy adds it for the suite only.
 */
export class ContractS3BlobStore extends S3BlobStore {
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

/** The contract harness for `bucket`, which must exist and be empty. */
export function s3BlobStoreHarness(client: S3Client, bucket: string): BlobStoreHarness {
  const store = new ContractS3BlobStore({ client, bucket });
  return {
    store,
    // Changes the size too, which is what a ranged read can detect.
    tamper: async (key) => {
      const body = await readAll(await store.get(key));
      await overwriteObject(client, bucket, key, new Uint8Array([...body, 0]));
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
      const stored = await headObject(client, bucket, key);
      return {
        filename: decodeURIComponent(stored.Metadata?.filename ?? ''),
        contentType: stored.ContentType ?? '',
      };
    },
  };
}
