import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// WP-207 AC5: CI runs `spur mapping test` on each sample mapping folder, as a child process, and
// every folder exits 0 (Gate G2 "Sample mappings pass", REQ-SCR-011).

const SAMPLES = fileURLToPath(
  new URL('../../../packages/test-fixtures/mappings/samples/', import.meta.url),
);
const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const run = promisify(execFile);

describe('WP-207 spur mapping test on the sample mappings', () => {
  const names = readdirSync(SAMPLES).sort();

  it('Gate G2 AC5 there are sample folders to run', () => {
    expect(names.length).toBeGreaterThanOrEqual(4);
  });

  for (const name of names) {
    it(`REQ-SCR-011 AC5 spur mapping test exits 0 on ${name}`, async () => {
      const result = await run(process.execPath, [BIN, 'mapping', 'test', join(SAMPLES, name)]);
      expect(result.stdout).toMatch(/\n\d+ passed, 0 failed\n$/);
      expect(result.stdout).not.toContain('FAIL');
    });
  }
});
