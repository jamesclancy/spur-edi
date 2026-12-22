import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

describe('REQ-BLOB-001 CR-025 presigned PUT metadata in the local stores', () => {
  const upload = { filename: 'Bestellung März.edi', contentType: 'application/octet-stream' };

  it('CR-025 the memory store rejects malformed meta and clears it on delete', async () => {
    const store = new MemoryBlobStore();
    await expect(
      store.presignPut('t/u/1', 60, { filename: 1 } as unknown as { filename: string }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(store.presignedMeta('t/u/1')).toBeUndefined();
    await store.presignPut('t/u/1', 60, upload);
    await store.presignPut('t/u/1', 60);
    expect(store.presignedMeta('t/u/1')).toBeUndefined();
    await store.presignPut('t/u/1', 60, upload);
    await store.delete('t/u/1');
    expect(store.presignedMeta('t/u/1')).toBeUndefined();
  });

  it('CR-025 the folder store keeps meta in a presign sidecar that never collides with a key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-blob-'));
    try {
      const store = new FolderBlobStore({ root });
      await store.presignPut('t/u/1', 60, upload);
      expect(JSON.parse(await readFile(join(root, 'presign', 't', 'u', '1.json'), 'utf8'))).toEqual(
        upload,
      );
      await store.put('t/u/1.json', new Uint8Array([1]), meta);
      expect(await store.presignedMeta('t/u/1')).toEqual(upload);
      expect(await store.presignedMeta('t/u/1.json')).toBeUndefined();
      await store.presignPut('t/u/1', 60);
      expect(await store.presignedMeta('t/u/1')).toBeUndefined();
      await store.presignPut('t/u/2', 60, upload);
      await store.delete('t/u/2');
      expect(await store.presignedMeta('t/u/2')).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('CR-025 a corrupt folder presign sidecar fails with SpurError INTERNAL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-blob-'));
    try {
      const store = new FolderBlobStore({ root });
      await store.presignPut('t/u/3', 60, upload);
      const path = join(root, 'presign', 't', 'u', '3.json');
      await writeFile(path, '{');
      await expect(store.presignedMeta('t/u/3')).rejects.toMatchObject({ code: 'INTERNAL' });
      await writeFile(path, '{"filename":1}');
      await expect(store.presignedMeta('t/u/3')).rejects.toMatchObject({ code: 'INTERNAL' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
