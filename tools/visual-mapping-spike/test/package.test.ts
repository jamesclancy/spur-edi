import { describe, expect, it } from 'vitest';
import { readRepoFile } from './helpers.ts';

describe('WP-710 AC4 the spike stays private', () => {
  const pkg = JSON.parse(readRepoFile('tools/visual-mapping-spike/package.json')) as Record<
    string,
    unknown
  >;

  it('WP-710 AC4 the tool is private, unpublished, and has no runtime dependency', () => {
    expect(pkg.private).toBe(true);
    expect(pkg.publishConfig).toBeUndefined();
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.exports).toBeUndefined();
    expect(pkg.scripts).not.toHaveProperty('build');
  });

  it('WP-710 AC4 no product package depends on the tool', () => {
    const lock = readRepoFile('pnpm-lock.yaml');
    const importers = lock.split(/^ {2}(?=\S)/m).filter((b) => b.includes('visual-mapping-spike'));
    expect(importers.map((b) => b.split(':')[0])).toEqual(['tools/visual-mapping-spike']);
  });
});
