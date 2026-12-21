// Compiled grammar cache (REQ-GRM-003): each effective grammar compiles once per process.
import { checksumGrammar, compileGrammar, type EffectiveGrammar } from './compile.ts';
import { type GrammarSource, type ResolvedGrammar, resolveGrammar } from './resolve.ts';
import type { GrammarRef } from './types.ts';

/** Default number of compiled grammars a cache keeps. */
export const GRAMMAR_CACHE_LIMIT = 256;

export interface GrammarCacheOptions {
  /** Most entries kept; the least recently used is evicted first. Defaults to 256. */
  limit?: number;
  /** The compiler; tests inject a spy. Defaults to `compileGrammar`. */
  compile?: (resolved: ResolvedGrammar, checksum: string) => EffectiveGrammar;
}

/** A bounded LRU cache of compiled grammars keyed by checksum. */
export class GrammarCache {
  readonly #entries = new Map<string, EffectiveGrammar>();
  readonly #limit: number;
  readonly #compile: (resolved: ResolvedGrammar, checksum: string) => EffectiveGrammar;

  constructor(options: GrammarCacheOptions = {}) {
    this.#limit = Math.max(1, options.limit ?? GRAMMAR_CACHE_LIMIT);
    this.#compile = options.compile ?? compileGrammar;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The compiled form of `resolved`, compiling it only on a cache miss. */
  get(resolved: ResolvedGrammar): EffectiveGrammar {
    const checksum = checksumGrammar(resolved);
    const hit = this.#entries.get(checksum);
    if (hit !== undefined) {
      this.#entries.delete(checksum);
      this.#entries.set(checksum, hit);
      return hit;
    }
    const compiled = this.#compile(resolved, checksum);
    this.#entries.set(checksum, compiled);
    if (this.#entries.size > this.#limit) {
      this.#entries.delete(this.#entries.keys().next().value as string);
    }
    return compiled;
  }

  clear(): void {
    this.#entries.clear();
  }
}

/** The process-wide cache `loadGrammar` uses by default. */
export const grammarCache = new GrammarCache();

export interface LoadedGrammar {
  readonly resolved: ResolvedGrammar;
  readonly compiled: EffectiveGrammar;
}

/** Resolves `ref` against `source` and returns it with its compiled form from `cache`. */
export function loadGrammar(
  ref: GrammarRef,
  source: GrammarSource,
  cache: GrammarCache = grammarCache,
): LoadedGrammar {
  const resolved = resolveGrammar(ref, source);
  return { resolved, compiled: cache.get(resolved) };
}
