import type { ArtifactIndexDoc } from '@spur/ports';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { INDEX_DOC_FIELDS, toIndexDoc } from '../src/to-doc.ts';
import { fullArtifact } from './fixtures.ts';

describe('section 7 index document mapping', () => {
  it('section 7 ArtifactIndexDoc has no payload field and no tree', () => {
    expectTypeOf<ArtifactIndexDoc>().not.toHaveProperty('blob');
    expectTypeOf<ArtifactIndexDoc>().not.toHaveProperty('tree');
    expectTypeOf<ArtifactIndexDoc>().not.toHaveProperty('leaseUntil');
    expectTypeOf<(typeof INDEX_DOC_FIELDS)[number]>().toEqualTypeOf<keyof ArtifactIndexDoc>();
  });

  it('section 7 to-doc drops blob, tree and lease and keeps every other field', () => {
    const item = fullArtifact();
    const doc = toIndexDoc(item);
    expect(doc).not.toHaveProperty('blob');
    expect(doc).not.toHaveProperty('tree');
    expect(doc).not.toHaveProperty('leaseUntil');
    const { blob: _b, tree: _t, leaseUntil: _l, ...rest } = item;
    expect(doc).toEqual(rest);
    expect(Object.keys(doc).sort()).toEqual([...INDEX_DOC_FIELDS].sort());
  });

  it('section 7 to-doc drops unknown fields, including payload-like ones', () => {
    const item = {
      ...fullArtifact(),
      payload: 'UNB+UNOA:2',
      bytes: new Uint8Array([1]),
      error: { code: 'PARSE_SYNTAX', message: 'x', raw: 'ISA*00' },
    } as unknown as Parameters<typeof toIndexDoc>[0];
    const doc = toIndexDoc(item) as unknown as Record<string, unknown>;
    expect(doc).not.toHaveProperty('payload');
    expect(doc).not.toHaveProperty('bytes');
    expect(doc.error).toEqual({ code: 'PARSE_SYNTAX', message: 'x' });
  });

  it('section 7 to-doc keeps version for external versioning and omits unset fields', () => {
    const { editype: _e, filename: _f, error: _x, ...minimal } = fullArtifact({ version: 12 });
    const doc = toIndexDoc(minimal);
    expect(doc.version).toBe(12);
    expect(doc).not.toHaveProperty('filename');
    expect(doc).not.toHaveProperty('error');
  });

  it('section 7 to-doc copies arrays instead of sharing them', () => {
    const item = fullArtifact();
    const doc = toIndexDoc(item);
    item.parentIds.push('later');
    expect(doc.parentIds).toEqual(['0190a000-0000-7000-8000-0000000000c1']);
  });
});
