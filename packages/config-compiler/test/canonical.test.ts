import { SpurError } from '@spur/domain';
import { makeConfig } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { SnapshotCache } from '../src/cache.ts';
import { canonicalJson, compareStrings, configChecksum } from '../src/canonical.ts';

const A = '0190a000-0000-7000-8000-00000000000a';

describe('WP-012 canonical JSON', () => {
  it('REQ-ARC-006 WP-012 keys are sorted at every depth and whitespace is dropped', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}',
    );
  });

  it('REQ-ARC-006 WP-012 key order of the input does not change the output', () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });

  it('REQ-ARC-006 WP-012 undefined properties are left out and undefined array items become null', () => {
    expect(canonicalJson({ a: undefined, b: [undefined, 1] })).toBe('{"b":[null,1]}');
  });

  it('REQ-ARC-006 WP-012 sorting uses code units, not the host locale', () => {
    expect(['b', 'a', 'B', 'é', 'e'].sort(compareStrings)).toEqual(['B', 'a', 'b', 'e', 'é']);
    expect(canonicalJson({ b: 1, B: 2, a: 3 })).toBe('{"B":2,"a":3,"b":1}');
  });

  it('WP-012 values that are not JSON are rejected with SpurError', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(SpurError);
    expect(() => canonicalJson({ a: new Date(0) })).toThrow(SpurError);
    expect(() => canonicalJson({ a: () => 1 })).toThrow(SpurError);
  });

  it('REQ-ARC-006 WP-012 the checksum covers content only, not version, checksum or build time', () => {
    const base = makeConfig(A, 'x');
    const same = { ...base, version: 7, checksum: 'other', builtAt: '2027-01-01T00:00:00.000Z' };
    expect(configChecksum(base)).toBe(configChecksum(same));
    expect(configChecksum(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(
      configChecksum({
        ...base,
        partnerGroups: [{ id: 'g', code: 'G', name: 'G', partnerIds: [] }],
      }),
    ).not.toBe(configChecksum(base));
  });
});

describe('WP-012 snapshot cache', () => {
  it('REQ-ARC-006 WP-012 an older version never replaces a newer cached one', () => {
    const cache = new SnapshotCache(4);
    cache.set({ ...makeConfig(A, 'a2'), version: 2 });
    cache.set({ ...makeConfig(A, 'a1'), version: 1 });
    expect(cache.get(A, 2)?.checksum).toBe('a2');
    expect(cache.get(A, 1)).toBeUndefined();
  });
});
