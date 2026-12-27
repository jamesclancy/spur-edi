// Where `expect.archives` reads archive copies (WP-314h, REQ-CH-012): the tenant's archive prefix
// `t/<tenantId>/archive/<channelId>/<yyyy>/<mm>/` (section 7) in the product's object store. The
// runner may not import the AWS SDK (AGENTS.md), so the S3 store uses the `s3` channel client of
// `@spur/adapters-aws`, as the `s3` twin does.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { S3ClientConfig, S3ClientFactory } from '@spur/channels';
import { SetupError } from '../target.ts';
import type { ArchiveStore } from './target.ts';

async function bytesOf(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/**
 * The product's bucket on the local S3 server (`SPUR_S3_*`, the `local` adapter set), or on
 * `aws` the staging payload bucket read with the operator's credentials (WP-608g).
 */
export function s3ArchiveStore(
  clientFactory: S3ClientFactory,
  config: S3ClientConfig,
  bucket: string,
): ArchiveStore {
  const client = () => clientFactory(config);
  return {
    async list(prefix) {
      return (await client().list(bucket, prefix)).map((o) => o.key);
    },
    async read(key) {
      return bytesOf(await client().get(bucket, key));
    },
  };
}

/**
 * The blob folder of the memory runtime (`SPUR_BLOB_DIR`), where `FolderBlobStore` keeps each
 * object under `objects/<key>`. A missing folder holds no objects.
 */
export function folderArchiveStore(root: string): ArchiveStore {
  const pathOf = (key: string) => join(root, 'objects', ...key.split('/').filter((s) => s !== ''));
  return {
    async list(prefix) {
      let entries: { name: string; isFile(): boolean }[];
      try {
        entries = await readdir(pathOf(prefix), { withFileTypes: true });
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return [];
        throw error;
      }
      return entries
        .filter((e) => e.isFile())
        .map((e) => `${prefix}${e.name}`)
        .sort();
    },
    read: (key) => readFile(pathOf(key)),
  };
}

/**
 * `store` limited to the keys under `prefix`, the scenario tenant's archive prefix of one channel
 * (`t/<tenantId>/archive/<channelId>/`, CR-065 decision point 3): a list or read of any other key
 * is refused before the store is asked, so the operator's credentials never read another tenant's
 * copies (REQ-SEC-001). The message names the rule only, never the key.
 */
export function scopedArchiveStore(store: ArchiveStore, prefix: string): ArchiveStore {
  const inside = (key: string) =>
    prefix.endsWith('/') && key.startsWith(prefix) && !key.split('/').includes('..');
  const refuse = () => new SetupError("an archive key outside the scenario tenant's prefix");
  return {
    async list(at) {
      if (!inside(at)) throw refuse();
      const keys = await store.list(at);
      // A store that answers more than it was asked for is not trusted either.
      if (keys.some((k) => !inside(k))) throw refuse();
      return keys;
    },
    async read(key) {
      if (!inside(key)) throw refuse();
      return store.read(key);
    },
  };
}
