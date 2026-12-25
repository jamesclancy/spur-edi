import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// WP-540 AC4: every axe call in apps/web/e2e, the gate audit journey included, goes through the
// shared helper in e2e/helpers.ts, whose tags include wcag21a (SC 2.5.3 Label in Name).
const E2E = fileURLToPath(new URL('../e2e/', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('console e2e axe helper (WP-540)', () => {
  it('REQ-WEB-007 AC4 no e2e file outside helpers.ts builds its own axe run', () => {
    const offenders = sources(E2E)
      .filter((path) => relative(E2E, path) !== 'helpers.ts')
      .filter((path) =>
        /@axe-core\/playwright|AxeBuilder|withTags\(/.test(readFileSync(path, 'utf8')),
      )
      .map((path) => relative(E2E, path));
    expect(offenders).toEqual([]);
  });

  it('REQ-WEB-007 AC4 the shared helper runs the holdout runner tag set, wcag21a included', () => {
    const helpers = readFileSync(join(E2E, 'helpers.ts'), 'utf8');
    const tags = /export const AXE_TAGS = \[([^\]]*)\]/.exec(helpers)?.[1];
    expect(tags?.match(/'[^']+'/g)?.map((t) => t.slice(1, -1))).toEqual([
      'wcag2a',
      'wcag2aa',
      'wcag21a',
      'wcag21aa',
      'wcag22aa',
    ]);
    expect(helpers).toMatch(/new AxeBuilder\(\{ page \}\)\.withTags\(AXE_TAGS\)/);
    // No rule is switched off to make a page pass (AC5).
    expect(helpers).not.toMatch(/disableRules|\.options\(/);
  });

  it('REQ-WEB-007 AC4 the gate audit journey uses the shared helper and records its tags', () => {
    const journey = readFileSync(join(E2E, 'journeys/2-a11y-audit.spec.ts'), 'utf8');
    expect(journey).toContain("from '../helpers.ts'");
    expect(journey).toMatch(/axeAnalyze\(page\)/);
    expect(journey).toMatch(/axeTags: AXE_TAGS/);
  });
});
