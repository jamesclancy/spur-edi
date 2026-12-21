import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FolderBlobStore, MemoryBlobStore, TestClock } from '../src/index.ts';

const meta = {
  tenantId: '0190a000-0000-7000-8000-000000000001',
  artifactId: '0190a000-0000-7000-8000-0000000000a1',
  contentType: 'text/plain',
};

describe('REQ-BLOB-001 local blob stores', () => {
  it('REQ-BLOB-001 folder store defaults to .data/blobs', () => {
    expect(new FolderBlobStore().root).toBe(join(process.cwd(), '.data/blobs'));
  });

  it('REQ-BLOB-002 rejects incomplete metadata', async () => {
    const store = new MemoryBlobStore();
    await expect(
      store.put('k', new Uint8Array([1]), { ...meta, tenantId: '' }),
    ).rejects.toMatchObject({ name: 'SpurError', code: 'CONFIG_INVALID' });
  });

  it('REQ-BLOB-001 presigned URLs carry the operation and an expiry from the clock', async () => {
    const store = new MemoryBlobStore({
      clock: new TestClock('2026-12-21T00:00:00.000Z'),
      presignBaseUrl: 'http://localhost:4000/blobs/',
    });
    expect(await store.presignPut('t/a b/1', 60)).toBe(
      `http://localhost:4000/blobs/t/a%20b/1?op=put&expires=${Date.UTC(2026, 11, 21) / 1000 + 60}`,
    );
  });

  it('REQ-BLOB-001 a folder object whose put never finished reads as missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-blob-'));
    try {
      const store = new FolderBlobStore({ root });
      await store.put('t/x/1', new Uint8Array([1, 2]), meta);
      await writeFile(join(root, 'meta', 't', 'x', '1.json'), '');
      await expect(store.get('t/x/1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('REQ-BLOB-002 a corrupt or truncated folder metadata file fails with SpurError INTERNAL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-blob-'));
    try {
      const store = new FolderBlobStore({ root });
      await store.put('t/x/2', new Uint8Array([1, 2]), meta);
      const metaFile = join(root, 'meta', 't', 'x', '2.json');
      for (const text of ['{"tenantId":"0190a', '{"tenantId":"t"}', 'null']) {
        await writeFile(metaFile, text);
        await expect(store.get('t/x/2')).rejects.toMatchObject({
          name: 'SpurError',
          code: 'INTERNAL',
          details: { key: 't/x/2' },
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
