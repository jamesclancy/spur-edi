import { describe, expect, it } from 'vitest';
import { INDEX_PATTERN, indexName } from '../src/index-name.ts';

describe('section 7 monthly index names', () => {
  it.each([
    ['2026-11-15T10:00:00.000Z', 'artifacts-2026.11'],
    ['2026-01-01T00:00:00.000Z', 'artifacts-2026.01'],
    ['2026-12-31T23:59:59.999Z', 'artifacts-2026.12'],
    ['2026-12-31T23:30:00-02:00', 'artifacts-2027.01'],
    ['2026-03-01T00:30:00+01:00', 'artifacts-2026.02'],
  ])('section 7 %s lands in %s (UTC month)', (createdAt, name) => {
    expect(indexName(createdAt)).toBe(name);
  });

  it('section 7 every index name matches the template pattern', () => {
    const pattern = new RegExp(`^${INDEX_PATTERN.replace('*', '.*')}$`);
    expect(indexName('2026-11-15T10:00:00.000Z')).toMatch(pattern);
  });

  it('section 7 rejects a createdAt that is not an instant', () => {
    expect(() => indexName('soon')).toThrow(expect.objectContaining({ code: 'FIELD_INVALID' }));
  });
});
