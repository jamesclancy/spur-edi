import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BlobMeta, BlobStore, PresignPutMeta } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError, readAll } from './helpers.ts';

export interface BlobStoreHarness {
  store: BlobStore;
  /** Changes the stored bytes of `key` behind the store's back, to prove hash verification. */
  tamper?: (key: string) => Promise<void>;
  /**
   * The metadata the last presigned PUT for `key` was signed with, or undefined when it had
   * none (CR-025). Local stores read their record; an S3 store reads the signed URL.
   */
  presignedMeta: (key: string) => Promise<PresignPutMeta | undefined>;
}

const TENANT = '0190a000-0000-7000-8000-000000000001';
const ARTIFACT = '0190a000-0000-7000-8000-0000000000a1';
const meta: BlobMeta = { tenantId: TENANT, artifactId: ARTIFACT, contentType: 'application/edi' };
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const BODY = bytes('UNB+UNOC:3+SENDER+RECEIVER+261221:1200+1');

/** REQ-ARC-003 shared BlobStore suite (REQ-BLOB-001, REQ-BLOB-002, REQ-BLOB-004). */
export function describeBlobStore(
  name: string,
  makeAdapter: AdapterFactory<BlobStoreHarness>,
  cleanup: AdapterCleanup<BlobStoreHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 BlobStore contract: ${name}`, () => {
    let h: BlobStoreHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-BLOB-002 put returns a ref with size and SHA-256, and get returns the bytes', async () => {
      const ref = await h.store.put('t/a/in/1', BODY, meta);
      expect(ref).toMatchObject({ key: 't/a/in/1', size: BODY.length, sha256: sha256(BODY) });
      expect(await readAll(await h.store.get('t/a/in/1'))).toEqual(BODY);
    });

    it('REQ-BLOB-001 accepts a Readable body', async () => {
      const ref = await h.store.put(
        't/a/in/2',
        Readable.from([BODY.slice(0, 5), BODY.slice(5)]),
        meta,
      );
      expect(ref.size).toBe(BODY.length);
      expect(await readAll(await h.store.get('t/a/in/2'))).toEqual(BODY);
    });

    it('REQ-BLOB-001 a second put to the same key fails with SpurError', async () => {
      await h.store.put('t/a/in/3', BODY, meta);
      await expectSpurError(h.store.put('t/a/in/3', bytes('other'), meta), 'CONFLICT');
      expect(await readAll(await h.store.get('t/a/in/3'))).toEqual(BODY);
    });

    it('REQ-BLOB-002 put rejects a body that does not match the given SHA-256', async () => {
      await expectSpurError(
        h.store.put('t/a/in/4', BODY, { ...meta, sha256: sha256(bytes('x')) }),
        'CONFIG_INVALID',
      );
      await expectSpurError(h.store.get('t/a/in/4'), 'NOT_FOUND');
    });

    it('REQ-BLOB-002 a tampered object fails the read', async (ctx) => {
      if (h.tamper === undefined) ctx.skip();
      await h.store.put('t/a/in/5', BODY, meta);
      await h.tamper?.('t/a/in/5');
      await expectSpurError(h.store.get('t/a/in/5'), 'INTERNAL');
      await expectSpurError(h.store.get('t/a/in/5', { offset: 0, length: 3 }), 'INTERNAL');
    });

    it('REQ-BLOB-004 a ranged read returns exactly length bytes from offset', async () => {
      await h.store.put('t/a/in/6', BODY, meta);
      expect(await readAll(await h.store.get('t/a/in/6', { offset: 4, length: 7 }))).toEqual(
        BODY.slice(4, 11),
      );
      expect(
        await readAll(await h.store.get('t/a/in/6', { offset: 0, length: BODY.length })),
      ).toEqual(BODY);
      await expectSpurError(
        h.store.get('t/a/in/6', { offset: BODY.length - 2, length: 5 }),
        'CONFIG_INVALID',
      );
      await expectSpurError(h.store.get('t/a/in/6', { offset: -1, length: 2 }), 'CONFIG_INVALID');
      await expectSpurError(h.store.get('t/a/in/6', { offset: 0, length: 0 }), 'CONFIG_INVALID');
    });

    it('REQ-BLOB-002 get of a missing key fails with NOT_FOUND', async () => {
      await expectSpurError(h.store.get('t/a/in/missing'), 'NOT_FOUND');
    });

    it('REQ-BLOB-001 delete removes the object and is a no-op for a missing key', async () => {
      await h.store.put('t/a/in/7', BODY, meta);
      await h.store.delete('t/a/in/7');
      await expectSpurError(h.store.get('t/a/in/7'), 'NOT_FOUND');
      await h.store.delete('t/a/in/7');
    });

    it('REQ-BLOB-001 presigned URLs name the key and the expiry', async () => {
      await h.store.put('t/a/in/8', BODY, meta);
      for (const url of [
        await h.store.presignGet('t/a/in/8', 60),
        await h.store.presignPut('t/a/in/9', 60),
      ]) {
        const parsed = new URL(url);
        expect(decodeURIComponent(parsed.pathname + parsed.search)).toMatch(/t\/a\/in\/[89]/);
        expect(parsed.searchParams.get('expires')).toMatch(/^\d+$/);
      }
      await expectSpurError(h.store.presignGet('t/a/in/8', 0), 'CONFIG_INVALID');
    });

    it('REQ-BLOB-001 CR-025 presignPut with meta names the key and expiry and records the meta', async () => {
      const upload: PresignPutMeta = {
        filename: 'orders.edi',
        contentType: 'application/octet-stream',
      };
      const url = new URL(await h.store.presignPut('t/a/uploads/10', 300, upload));
      expect(decodeURIComponent(url.pathname + url.search)).toContain('t/a/uploads/10');
      expect(url.searchParams.get('expires')).toMatch(/^\d+$/);
      expect(await h.presignedMeta('t/a/uploads/10')).toEqual(upload);
    });

    it('REQ-BLOB-001 CR-025 presignPut with two arguments records no meta', async () => {
      const url = new URL(await h.store.presignPut('t/a/uploads/11', 300));
      expect(decodeURIComponent(url.pathname + url.search)).toContain('t/a/uploads/11');
      expect(url.searchParams.get('expires')).toMatch(/^\d+$/);
      expect(await h.presignedMeta('t/a/uploads/11')).toBeUndefined();
    });

    it('REQ-BLOB-001 rejects keys that escape the store', async () => {
      await expectSpurError(h.store.put('../escape', BODY, meta), 'CONFIG_INVALID');
      await expectSpurError(h.store.put('/abs', BODY, meta), 'CONFIG_INVALID');
      await expectSpurError(h.store.put('', BODY, meta), 'CONFIG_INVALID');
    });
  });
}
