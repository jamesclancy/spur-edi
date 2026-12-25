import { randomUUID } from 'node:crypto';
import { GetObjectTaggingCommand } from '@aws-sdk/client-s3';
import { presignPutHeaders } from '@spur/domain';
import type { BlobMeta } from '@spur/ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bootstrapBucket,
  createLocalS3Client,
  parseLocalStackEnv,
  retentionTagHeaders,
  S3BlobStore,
} from '../../src/index.ts';
import { stackEnv } from './stack-env.ts';

// WP-604 AC7 against the local S3 server pinned in docker/compose.yaml: with retention tagging on,
// S3 stores the tag the bucket lifecycle rules select on (Q-703). With it off, the WP-313 suite in
// s3-blob-store.int.test.ts runs unchanged.

const env = parseLocalStackEnv(stackEnv());
const client = createLocalS3Client(env);
const bucket = `r-${randomUUID()}`;
const store = new S3BlobStore({ client, bucket, retentionTags: true });
const meta: BlobMeta = {
  tenantId: '0190a000-0000-7000-8000-000000000001',
  artifactId: '0190a000-0000-7000-8000-0000000000a1',
  contentType: 'application/edi',
};

const tagsOf = async (key: string) =>
  (await client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }))).TagSet ?? [];

beforeAll(async () => {
  await bootstrapBucket(client, bucket);
});
afterAll(() => client.destroy());

describe('S3BlobStore retention tags against the local S3 server (WP-604)', () => {
  it('REQ-BLOB-003 Q-703 AC7 a put under each key class carries its spur-retention tag', async () => {
    const cases: [string, string | undefined][] = [
      ['t/a/in/2026/12/25/f1', 'payload'],
      ['t/a/proc/2026/12/25/f1/0.cdx', 'payload'],
      ['t/a/out/2026/12/25/f1', 'payload'],
      ['t/a/inbox/c1/u1', 'payload'],
      ['t/a/archive/c1/2026/12/order.edi', 'archive'],
      ['t/a/config/7.json.zst', undefined],
      ['t/a/bundles/b1.zip', undefined],
      ['t/a/tests/m1/c1/input', undefined],
    ];
    for (const [key, retention] of cases) {
      await store.put(key, new TextEncoder().encode(key), meta);
      expect(await tagsOf(key), key).toEqual(
        retention === undefined ? [] : [{ Key: 'spur-retention', Value: retention }],
      );
    }
  });

  it('Q-073 Q-703 AC7 a presigned staged upload stores the staging tag it was signed with', async () => {
    const key = 't/a/uploads/u1';
    const upload = { filename: 'orders.edi', contentType: 'application/edi' };
    const url = await store.presignPut(key, 300, upload);
    const headers = { ...presignPutHeaders(upload), ...retentionTagHeaders(key) };
    const response = await fetch(url, { method: 'PUT', headers, body: 'UNA:+.? ' });
    expect(response.status).toBe(200);
    expect(await tagsOf(key)).toEqual([{ Key: 'spur-retention', Value: 'staging' }]);
    // Without the signed tag header the signature does not match.
    const unsigned = await fetch(await store.presignPut('t/a/uploads/u2', 300, upload), {
      method: 'PUT',
      headers: presignPutHeaders(upload),
      body: 'x',
    });
    expect(unsigned.status).toBe(403);
  });
});
