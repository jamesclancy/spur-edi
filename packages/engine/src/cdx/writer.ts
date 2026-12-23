import { constants, zstdCompressSync } from 'node:zlib';
import { idSchema, SpurError } from '@spur/domain';
import {
  type CdxEntry,
  type CdxKind,
  cdxHeaderLength,
  encodeCdxHeader,
  MAX_CDX_BYTES,
  MAX_CDX_TREES,
} from './format.ts';

export interface CdxObject {
  readonly bytes: Uint8Array;
  /** Where each record is, by the number `append` returned for it. */
  readonly records: readonly CdxEntry[];
}

/**
 * Builds one chunk object in memory. The process job appends to it during its one pass and writes
 * it once, at the end. Offsets are known only then, because the index comes first.
 */
export class CdxWriter {
  readonly #records: { kind: CdxKind; artifactId: string; frame: Uint8Array }[] = [];
  #frameBytes = 0;
  #trees = 0;

  get size(): number {
    return this.#records.length;
  }

  /**
   * Adds a JSON body as a record and returns its number. Trees are limited in number, all records
   * together in bytes (Q-265). A record over either limit throws FILE_TOO_LARGE and leaves the
   * writer as it was.
   */
  append(kind: CdxKind, artifactId: string, body: unknown): number {
    if (!idSchema.safeParse(artifactId).success) {
      throw new SpurError('INTERNAL', 'A chunk object record needs a UUID artifact id');
    }
    if (kind === 'tree' && this.#trees >= MAX_CDX_TREES) {
      throw new SpurError('FILE_TOO_LARGE', `A chunk object holds ${MAX_CDX_TREES} trees`, {
        details: { limit: MAX_CDX_TREES },
      });
    }
    // The frame checksum stands in for the object's SHA-256, which a ranged read cannot check.
    const frame = zstdCompressSync(Buffer.from(JSON.stringify(body), 'utf8'), {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    });
    const total = cdxHeaderLength(this.#records.length + 1) + this.#frameBytes + frame.length;
    if (total > MAX_CDX_BYTES) {
      throw new SpurError('FILE_TOO_LARGE', `A chunk object holds ${MAX_CDX_BYTES} bytes`, {
        details: { limit: MAX_CDX_BYTES },
      });
    }
    this.#frameBytes += frame.length;
    if (kind === 'tree') this.#trees += 1;
    return this.#records.push({ kind, artifactId, frame }) - 1;
  }

  finish(): CdxObject {
    let offset = cdxHeaderLength(this.#records.length);
    const records = this.#records.map(({ kind, artifactId, frame }): CdxEntry => {
      const entry = { kind, artifactId, offset, length: frame.length };
      offset += frame.length;
      return entry;
    });
    const frames = this.#records.map((r) => r.frame);
    return { bytes: Buffer.concat([encodeCdxHeader(records), ...frames]), records };
  }
}
