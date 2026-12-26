// WP-112 AC3: the nightly workflow runs every property suite with 100,000 cases per grammar and
// fails the job on any failure.
import { describe, expect, it } from 'vitest';

// Read through Vite's import.meta.glob, so the test needs no Node I/O (REQ-CON-002).
const files = import.meta.glob(
  ['../../../../.github/workflows/nightly.yml', '../codec-conformance.test.ts', './*.test.ts'],
  { query: '?raw', import: 'default', eager: true },
);
const workflow = files['../../../../.github/workflows/nightly.yml'] ?? '';
const exists = (suite: string): boolean =>
  Object.hasOwn(files, suite.replace(/^test\/property\//, './').replace(/^test\//, '../'));

describe('WP-112 nightly property workflow', () => {
  it('AC3 section-17 runs on a schedule with SPUR_PROPERTY_RUNS=100000', () => {
    expect(workflow).toMatch(/^on:\n {2}schedule:\n {4}- cron: ["'][^"']+["']/m);
    expect(workflow).toMatch(/SPUR_PROPERTY_RUNS: ["']100000["']/);
    // The matrix value reaches the script through env:, never inline (section 16).
    expect(workflow).toMatch(/SUITE: \$\{\{ matrix\.suite \}\}/);
    expect(workflow).toMatch(/run: pnpm --filter @spur\/edi-core run test:property "\$SUITE"/);
  });

  it('AC3 section-17 covers every property suite file and lets no failure pass', () => {
    const suites = [...workflow.matchAll(/^ {10}- (test\/\S+\.test\.ts)$/gm)].map((m) => m[1]);
    expect(suites.sort()).toEqual([
      'test/codec-conformance.test.ts',
      'test/property/invalid.test.ts',
      'test/property/roundtrip.test.ts',
      'test/property/schemaless.test.ts',
    ]);
    for (const suite of suites) expect(exists(suite as string), suite).toBe(true);
    expect(workflow).not.toMatch(/continue-on-error/);
    expect(workflow).not.toMatch(/\|\| true/);
  });
});
