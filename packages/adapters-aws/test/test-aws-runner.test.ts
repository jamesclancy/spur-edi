import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Q-690: the real-account run is opt-in and never part of CI.

const runner = fileURLToPath(new URL('./aws/run.ts', import.meta.url));
const workflows = fileURLToPath(new URL('../../../.github/workflows/', import.meta.url));

describe('test:aws (WP-604)', () => {
  it('Q-690 AC8 without SPUR_AWS_TEST_ACCOUNT it exits 0 and says it skipped', () => {
    const { SPUR_AWS_TEST_ACCOUNT: _, ...env } = process.env;
    const result = spawnSync(process.execPath, [runner], { env, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^test:aws skipped: SPUR_AWS_TEST_ACCOUNT is not set/);
  });

  it('Q-690 AC8 no workflow under .github/workflows runs it', () => {
    const files = readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(`${workflows}${file}`, 'utf8');
      expect(text, file).not.toMatch(/test:aws|vitest\.aws\.config|SPUR_AWS_TEST_/);
    }
  });
});
