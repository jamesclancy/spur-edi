import { describe, expect, it } from 'vitest';
import {
  BoundedCache,
  clearPathCache,
  compileFieldAddress,
  compilePath,
  PATH_CACHE_LIMIT,
  parsePath,
} from '../src/index.ts';

describe('WP-101 bounded path cache', () => {
  it('WP-101 compilePath returns the cached AST for the same text', () => {
    clearPathCache();
    const a = compilePath('SG25/LIN');
    expect(compilePath('SG25/LIN')).toBe(a);
    const parsed = parsePath('BGM');
    expect(compilePath(parsed)).toBe(parsed);
    expect(compileFieldAddress('C002.1001')).toBe(compileFieldAddress('C002.1001'));
    const address = { field: '1' };
    expect(compileFieldAddress(address)).toBe(address);
  });

  it('WP-101 BoundedCache evicts the least recently used entry beyond its limit', () => {
    const cache = new BoundedCache<number>(2);
    let created = 0;
    const make = () => {
      created += 1;
      return created;
    };
    cache.getOrCreate('a', make);
    cache.getOrCreate('b', make);
    cache.getOrCreate('a', make);
    cache.getOrCreate('c', make);
    expect(cache.size).toBe(2);
    expect(cache.getOrCreate('a', make)).toBe(1);
    expect(cache.getOrCreate('b', make)).toBe(4);
    expect(PATH_CACHE_LIMIT).toBeGreaterThan(0);
  });

  it('WP-101 compilePath does not cache failures', () => {
    expect(() => compilePath('A/')).toThrow();
    expect(() => compilePath('A/')).toThrow();
  });
});
