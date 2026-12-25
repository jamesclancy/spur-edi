import type { Readable } from 'node:stream';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import type {
  BlobStore,
  CompiledConfig,
  ConfigPointer,
  ConfigSnapshots,
  TrackingStore,
} from '@spur/ports';
import { v5 as uuidv5 } from 'uuid';
import { SnapshotCache } from './cache.ts';
import { canonicalJson, sha256Hex } from './canonical.ts';
import { parseCompiledConfig } from './schema.ts';

/** Content type of a snapshot object: canonical JSON, zstd-compressed (section 5). */
export const SNAPSHOT_CONTENT_TYPE = 'application/zstd';

/** `t/<tenantId>/config/<version>.json.zst` (section 7 object storage layout). */
export function snapshotKey(tenantId: string, version: number): string {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new SpurError('INTERNAL', 'Snapshot versions start at 1', { details: { version } });
  }
  return `t/${tenantId}/config/${version}.json.zst`;
}

/** Deterministic artifact id of a snapshot object for the blob metadata (REQ-BLOB-002). */
export function snapshotArtifactId(tenantId: string, version: number): string {
  return uuidv5(`${tenantId.toLowerCase()}|config|${version}`, SPUR_ID_NAMESPACE);
}

/** The bytes of a snapshot object. */
export function encodeSnapshot(config: CompiledConfig): Uint8Array {
  return new Uint8Array(zstdCompressSync(Buffer.from(canonicalJson(config), 'utf8')));
}

/**
 * Freezes `value` and every object and array reached from it, in place, and returns it. A
 * snapshot is plain JSON data (no cycles), so a recursive walk is enough. Already frozen
 * subtrees are skipped.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/** Decompresses and validates a snapshot object. */
export function decodeSnapshot(bytes: Uint8Array): CompiledConfig {
  return parseCompiledConfig(JSON.parse(zstdDecompressSync(bytes).toString('utf8')));
}

export interface BlobConfigSnapshotsOptions {
  blobs: BlobStore;
  tracking: TrackingStore;
  /** Tenants kept in the in-memory cache (LRU). Default 256. */
  cacheTenants?: number;
  /** Attempts before `publish` gives up under contention. Default 20. */
  maxAttempts?: number;
}

const isConflict = (error: unknown): boolean =>
  error instanceof SpurError && error.code === 'CONFLICT';

async function readAll(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * `ConfigSnapshots` composed from the BlobStore and TrackingStore ports (REQ-ARC-006). It
 * imports no SDK, so it runs in every runtime. Snapshot objects are written once
 * (REQ-BLOB-001); the tracking store's config pointer names the current one.
 */
export class BlobConfigSnapshots implements ConfigSnapshots {
  readonly #blobs: BlobStore;
  readonly #tracking: TrackingStore;
  readonly #cache: SnapshotCache;
  readonly #maxAttempts: number;
  readonly #loading = new Map<string, Promise<CompiledConfig>>();

  constructor(options: BlobConfigSnapshotsOptions) {
    this.#blobs = options.blobs;
    this.#tracking = options.tracking;
    this.#cache = new SnapshotCache(options.cacheTenants);
    this.#maxAttempts = options.maxAttempts ?? 20;
  }

  /**
   * Reads the pointer and returns that version, from the cache when it is there, otherwise
   * downloaded (the blob store verifies the SHA-256, REQ-BLOB-002), decompressed, validated and
   * cached (R-03). The result is the cached object itself, shared by every caller and
   * deep-frozen: it is read-only, and a write into it throws `TypeError`. A caller that needs a
   * changed config copies only the part it changes.
   */
  async current(tenantId: string): Promise<CompiledConfig> {
    const pointer = await this.#tracking.getConfigPointer(tenantId);
    if (pointer === null) {
      throw new SpurError('NOT_FOUND', 'No config snapshot published for tenant', {
        details: { tenantId },
      });
    }
    const cached = this.#cache.get(tenantId, pointer.version);
    if (cached !== undefined) return cached;
    return this.#load(tenantId, pointer);
  }

  /** One download per tenant and version, even when calls overlap. */
  #load(tenantId: string, pointer: ConfigPointer): Promise<CompiledConfig> {
    const key = `${tenantId}|${pointer.version}`;
    let loading = this.#loading.get(key);
    if (loading === undefined) {
      loading = this.#download(tenantId, pointer).finally(() => this.#loading.delete(key));
      this.#loading.set(key, loading);
    }
    return loading;
  }

  async #download(tenantId: string, pointer: ConfigPointer): Promise<CompiledConfig> {
    const details = { tenantId, version: pointer.version, key: pointer.blobKey };
    let config: CompiledConfig;
    try {
      config = decodeSnapshot(await readAll(await this.#blobs.get(pointer.blobKey)));
    } catch (error) {
      throw new SpurError('INTERNAL', 'Config snapshot failed verification', {
        details: {
          ...details,
          ...(error instanceof SpurError ? { cause: error.code } : {}),
        },
        cause: error,
      });
    }
    if (config.tenantId !== tenantId || config.version !== pointer.version) {
      throw new SpurError('INTERNAL', 'Config snapshot does not match its pointer', {
        details: { ...details, snapshotVersion: config.version },
      });
    }
    deepFreeze(config);
    this.#cache.set(config);
    return config;
  }

  /**
   * Writes the next version and moves the pointer (REQ-ARC-006). The write-once object is the
   * claim on a version number: a publisher that loses the race for version N gets CONFLICT from
   * the blob store and takes N+1. The pointer then moves forward only, with a condition on the
   * version read, so it ends at the highest published version. Returns the new version.
   */
  async publish(tenantId: string, config: CompiledConfig): Promise<number> {
    if (config.tenantId !== tenantId) {
      throw new SpurError('CONFIG_INVALID', 'Snapshot tenant id does not match the target tenant', {
        details: { tenantId, snapshotTenantId: config.tenantId },
      });
    }
    const parsed = parseCompiledConfig(config);
    let floor = 0;
    for (let attempt = 0; attempt < this.#maxAttempts; attempt++) {
      const pointer = await this.#tracking.getConfigPointer(tenantId);
      const version = Math.max((pointer?.version ?? 0) + 1, floor + 1);
      const key = snapshotKey(tenantId, version);
      const body = encodeSnapshot({ ...parsed, version });
      try {
        await this.#blobs.put(key, body, {
          tenantId,
          artifactId: snapshotArtifactId(tenantId, version),
          contentType: SNAPSHOT_CONTENT_TYPE,
          sha256: sha256Hex(body),
        });
      } catch (error) {
        if (!isConflict(error)) throw error;
        floor = version;
        continue;
      }
      await this.#advancePointer(tenantId, { version, blobKey: key });
      return version;
    }
    throw new SpurError('CONFLICT', 'Could not claim a config snapshot version', {
      details: { tenantId, attempts: this.#maxAttempts },
    });
  }

  async #advancePointer(tenantId: string, next: ConfigPointer): Promise<void> {
    for (let attempt = 0; attempt < this.#maxAttempts; attempt++) {
      const pointer = await this.#tracking.getConfigPointer(tenantId);
      if (pointer !== null && pointer.version >= next.version) return;
      try {
        await this.#tracking.setConfigPointer(tenantId, next, pointer?.version ?? null);
        return;
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    }
    throw new SpurError('CONFLICT', 'Could not move the config pointer', {
      details: { tenantId, version: next.version, attempts: this.#maxAttempts },
    });
  }

  /** Cached version per tenant (diagnostics and tests). */
  cachedVersions(): Array<[tenantId: string, version: number]> {
    return this.#cache.versions();
  }
}
