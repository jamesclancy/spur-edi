import { describe, expect, it } from 'vitest';
import { deepFreeze } from '../src/index.ts';

describe('deepFreeze (WP-323, WP-325)', () => {
  it('R-03 WP-323 deepFreeze freezes nested values in place and skips primitives', () => {
    const value = { a: [{ b: 1 }], c: 'x', d: null };
    expect(deepFreeze(value)).toBe(value);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.a)).toBe(true);
    expect(Object.isFrozen(value.a[0])).toBe(true);
    expect(deepFreeze(3)).toBe(3);
    expect(deepFreeze(null)).toBe(null);
  });

  it('WP-325 a write into a nested object or array of a frozen value throws TypeError', () => {
    const value = deepFreeze({ list: [{ entries: { PCE: { x12: 'EA' } } }] });
    expect(() => {
      (value.list[0] as { entries: { PCE: { x12: string } } }).entries.PCE.x12 = 'XX';
    }).toThrow(TypeError);
    expect(() => (value.list as unknown[]).push({})).toThrow(TypeError);
  });
});
