// Hostile workbooks stay well within the 1,024 MiB `process` Lambda (WP-705 review, S1 to S4,
// Q-939 point 6). Each case runs in a fresh node process (test/xlsx-peak-child.ts), which
// reports how far its resident set grew past the peak before tokenizing.
// biome-ignore lint/style/noRestrictedImports: a test harness that runs a case in a fresh node process to measure peak memory; no I/O in the codec itself (REQ-CON-002).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CHILD = fileURLToPath(new URL('./xlsx-peak-child.ts', import.meta.url));
/** Growth allowed: an eighth of the Lambda, leaving room for the input, the text and the tree. */
const BUDGET_MIB = 128;

interface Result {
  growthMib: number;
  ms: number;
  fullMs?: number;
  records: number;
  issues: string[];
  issueCount: number;
}

function run(name: string): Result {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const node = [process.execPath, '--expose-gc', '--max-old-space-size=512', CHILD, name];
  // At the lowest priority, so the child does not slow the suites running beside it.
  const [command, ...args] = process.platform === 'win32' ? node : ['nice', '-n', '19', ...node];
  const child = spawnSync(command as string, args, { encoding: 'utf8', env, maxBuffer: 1 << 20 });
  expect(child.status, child.stderr.slice(-2000)).toBe(0);
  return JSON.parse(child.stdout) as Result;
}

describe('WP-705 xlsx hostile input memory', { timeout: 120_000 }, () => {
  it('S1 8,000 rows each with one cell at column XFD stay within budget', () => {
    const result = run('wide');
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
  });

  it('S2 400,000 nested elements are refused within budget', () => {
    const result = run('deep');
    expect(result.issues).toEqual(['The worksheet nests deeper than 256 elements']);
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
  });

  it('S3 Q-939 point 6 three parts claiming 256 MiB are refused without allocating', () => {
    const result = run('claims-over');
    expect(result.issues).toHaveLength(1);
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
  });

  it('S3 Q-939 point 6 three parts claiming 60 MiB each allocate only their real data', () => {
    const result = run('claims-under');
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
  });

  it('S4 Q-939 point 6 a 2,000-byte claim expanding to 512 MiB stops early', () => {
    const result = run('expand');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain('inflates past 2000 bytes');
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
    // Stopping at the claim takes a small fraction of decoding the whole stream.
    expect(result.ms).toBeLessThan((result.fullMs as number) / 4);
  });

  it('S6 SPEC-Q-939 a 4 MiB shared string in 110 rows is refused before the stored tree grows', () => {
    const result = run('amplify-4m');
    expect(result.issueCount).toBe(110);
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
  });

  it('S6 SPEC-Q-939 an 8 MiB shared string in 200 rows is refused before the stored tree grows', () => {
    const result = run('amplify-8m');
    expect(result.issueCount).toBe(200);
    expect(result.growthMib).toBeLessThan(BUDGET_MIB);
  });

  it('S6 SPEC-Q-939 cells at the 32,767-character limit stop at the text cap, stored within budget', () => {
    const result = run('amplify-cells');
    expect(result.issues).toEqual([
      expect.stringContaining('bytes as stored; the rest of the sheet is not read'),
    ]);
    // 64 MiB of stored text, turned into JSON, a Buffer and a zstd frame: well under 1 GiB.
    expect(result.growthMib).toBeLessThan(3 * BUDGET_MIB);
  });
});
