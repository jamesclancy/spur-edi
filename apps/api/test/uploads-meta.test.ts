import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryBlobStore } from '@spur/adapters-local';
import { type PresignPutMetaLike, presignPutHeaders } from '@spur/domain';
import type { PresignPutMeta } from '@spur/ports';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { clock, gql, NOW, PRESIGN_BASE, sign, T, testServer } from './fakes.ts';

const acme = async () => ({ authorization: `Bearer ${await sign()}`, 'x-spur-tenant': 'acme' });
const CREATE = `mutation { createUpload(purpose: SAMPLE, filename: "Bestellung März.edi") {
  uploadKey url expiresAt headers } }`;

/** A memory BlobStore that records every presignPut call. */
function spyBlobStore() {
  const store = new MemoryBlobStore({ clock, presignBaseUrl: PRESIGN_BASE });
  const calls: { key: string; ttlSeconds: number; meta: PresignPutMeta | undefined }[] = [];
  const blobs = {
    presignPut: (key: string, ttlSeconds: number, meta?: PresignPutMeta) => {
      calls.push({ key, ttlSeconds, meta });
      return store.presignPut(key, ttlSeconds, meta);
    },
  };
  return { store, calls, blobs };
}

describe('WP-518 REQ-API-005 CR-025 upload metadata through the API server', () => {
  it('REQ-API-005 Q-073 createUpload returns content-type and the percent-encoded filename, and the key holds no part of it', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, CREATE, await acme());
    expect(body.errors).toBeUndefined();
    const { uploadKey, url, expiresAt, headers } = body.data.createUpload;
    expect(headers).toEqual({
      'content-type': 'application/octet-stream',
      'x-amz-meta-filename': 'Bestellung%20M%C3%A4rz.edi',
    });
    expect(uploadKey).toMatch(new RegExp(`^t/${T.acme}/uploads/sample/[0-9a-f-]{36}$`));
    for (const part of ['Bestellung', 'März', 'M%C3%A4rz', '.edi']) {
      expect(uploadKey).not.toContain(part);
      expect(url).not.toContain(part);
    }
    expect(new Date(expiresAt).getTime() - NOW.getTime()).toBe(300_000);
  });

  it('REQ-API-005 CR-025 createUpload returns the signed metadata headers', async () => {
    const spy = spyBlobStore();
    const { yoga } = testServer({ blobs: spy.blobs });
    const { body } = await gql(yoga, CREATE, await acme());
    expect(body.errors).toBeUndefined();
    const { uploadKey, headers } = body.data.createUpload;
    expect(spy.calls).toHaveLength(1);
    const [call] = spy.calls;
    expect(call).toEqual({
      key: uploadKey,
      ttlSeconds: 300,
      meta: { filename: 'Bestellung März.edi', contentType: 'application/octet-stream' },
    });
    expect(headers).toEqual(presignPutHeaders(call?.meta));
    expect(spy.store.presignedMeta(uploadKey)).toEqual(call?.meta);
  });

  it('REQ-API-005 CR-025 Q-200 createUpload percent-encodes a printable ASCII filename', async () => {
    const { yoga } = testServer();
    const create = `mutation { createUpload(purpose: SAMPLE, filename: " 100% orders.edi") {
  headers } }`;
    const { body } = await gql(yoga, create, await acme());
    expect(body.errors).toBeUndefined();
    const { headers } = body.data.createUpload;
    expect(headers['x-amz-meta-filename']).toBe('%20100%25%20orders.edi');
    expect(decodeURIComponent(headers['x-amz-meta-filename'])).toBe(' 100% orders.edi');
  });

  it('CR-025 the domain meta shape equals the BlobStore port PresignPutMeta', () => {
    expectTypeOf<PresignPutMetaLike>().toEqualTypeOf<PresignPutMeta>();
  });
});

describe('WP-518 AC5 REQ-API-005 REQ-SEC-001 interim filename drop is gone', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const marker = ['SPEC', 'Q', '180'].join('-');
  const skip = new Set(['node_modules', 'dist', 'coverage', 'specs']);

  function* files(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) yield* files(path);
      else if (/\.(ts|tsx|js|mjs|cjs|json|graphql|sql|ya?ml)$/.test(entry.name)) yield path;
    }
  }

  it('REQ-API-005 no Q-180 interim marker remains in the code', () => {
    const hits = [...files(root)].filter((path) => readFileSync(path, 'utf8').includes(marker));
    expect(hits.map((path) => path.slice(root.length))).toEqual([]);
  });
});
