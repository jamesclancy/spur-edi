import type { FieldAddress, Path } from './ast.ts';
import { parseFieldAddress } from './field-address.ts';
import { parsePath } from './parse.ts';

/** Most parsed paths and field addresses kept; the least recently used is evicted first. */
export const PATH_CACHE_LIMIT = 1024;

/** Bounded least-recently-used map. */
export class BoundedCache<V> {
  readonly #entries = new Map<string, V>();
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get size(): number {
    return this.#entries.size;
  }

  getOrCreate(key: string, create: (key: string) => V): V {
    const hit = this.#entries.get(key);
    if (hit !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, hit);
      return hit;
    }
    const value = create(key);
    this.#entries.set(key, value);
    if (this.#entries.size > this.#limit) {
      const oldest = this.#entries.keys().next().value as string;
      this.#entries.delete(oldest);
    }
    return value;
  }

  clear(): void {
    this.#entries.clear();
  }
}

const paths = new BoundedCache<Path>(PATH_CACHE_LIMIT);
const addresses = new BoundedCache<FieldAddress>(PATH_CACHE_LIMIT);

/** A path as text or as an already parsed AST. */
export type PathInput = string | Path;
/** A field address as text or as an already parsed AST. */
export type FieldAddressInput = string | FieldAddress;

/** Parses a path through the bounded cache. Parsed paths are frozen, so sharing them is safe. */
export function compilePath(path: PathInput): Path {
  return typeof path === 'string' ? paths.getOrCreate(path, parsePath) : path;
}

/** Parses a field address through the bounded cache. */
export function compileFieldAddress(address: FieldAddressInput): FieldAddress {
  return typeof address === 'string' ? addresses.getOrCreate(address, parseFieldAddress) : address;
}

/** Empties both caches (tests). */
export function clearPathCache(): void {
  paths.clear();
  addresses.clear();
}
