import type { Clock } from '@spur/ports';

export interface CachedToken {
  token: string;
  /** Epoch milliseconds after which the token is not used. */
  expiresAt: number;
}

/**
 * The OAuth2 token cache of `http-out` (R-12): expired entries are dropped whenever the cache
 * is read or written, and it holds at most `MAX_ENTRIES`; when full, the entry that expires
 * first is dropped. Time comes from the Clock port (REQ-CON-006). Tokens never leave it except
 * through `get`.
 */
export class TokenCache {
  static readonly MAX_ENTRIES = 1000;
  readonly #entries = new Map<string, CachedToken>();
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Whether an entry is stored, without pruning; for tests. */
  has(key: string): boolean {
    return this.#entries.has(key);
  }

  /** The token for `key` if it has not expired. */
  get(key: string): string | undefined {
    this.#prune();
    return this.#entries.get(key)?.token;
  }

  set(key: string, value: CachedToken): void {
    this.#prune();
    if (!this.#entries.has(key) && this.#entries.size >= TokenCache.MAX_ENTRIES) {
      this.#evictFirstToExpire();
    }
    this.#entries.set(key, { ...value });
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  #prune(): void {
    const now = this.#clock.now().getTime();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
    }
  }

  #evictFirstToExpire(): void {
    let first: string | undefined;
    let firstAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt < firstAt) {
        first = key;
        firstAt = entry.expiresAt;
      }
    }
    if (first !== undefined) this.#entries.delete(first);
  }
}
