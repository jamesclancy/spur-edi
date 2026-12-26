// True peak memory of the TRADACOMS tokenizer on a generated 20 MB file (WP-702 AC7, REQ-GRM-005
// as CR-043 point 5 extends it to TRADACOMS): under four times the file size. The case runs in a
// fresh node process (test/tradacoms-peak-child.ts) under a --max-old-space-size of the heap in
// use after setup plus three times the input; the input bytes live outside the V8 heap and make
// the fourth. It passes when tokenizing and reading every record completes within that limit.
// biome-ignore lint/style/noRestrictedImports: a test harness that runs a case in a fresh node process to measure peak heap; no I/O in the codec itself (REQ-CON-002).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CHILD = fileURLToPath(new URL('./tradacoms-peak-child.ts', import.meta.url));
const MIB = 1024 * 1024;

function child(name: string, size: number, limitMib?: number) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const node = [
    process.execPath,
    '--expose-gc',
    '--max-semi-space-size=1',
    ...(limitMib === undefined ? [] : [`--max-old-space-size=${limitMib}`]),
    CHILD,
    name,
    String(size),
  ];
  // At the lowest priority, so the child does not slow the suites running beside it.
  const [command, ...args] = process.platform === 'win32' ? node : ['nice', '-n', '19', ...node];
  return spawnSync(command as string, args, { encoding: 'utf8', env, maxBuffer: MIB });
}

/** Runs case `name` under the heap after setup plus three times its input; returns its result. */
function withinFourTimes(name: string, size: number): Record<string, number> {
  const free = child(name, size);
  expect(free.status, free.stderr.slice(-2000)).toBe(0);
  const { baseline, bytes } = JSON.parse(free.stdout) as { baseline: number; bytes: number };
  const limit = Math.ceil(baseline / MIB) + Math.floor((3 * bytes) / MIB);
  const bounded = child(name, size, limit);
  expect(bounded.status, `${name} needs more than ${limit} MiB of heap`).toBe(0);
  const result = JSON.parse(bounded.stdout) as Record<string, number>;
  expect(result.bytes).toBeGreaterThanOrEqual(size);
  expect(result.issues).toBe(0);
  return result;
}

describe('WP-702 TRADACOMS peak memory', { timeout: 120_000 }, () => {
  it('REQ-GRM-005 AC7 tokenizing a generated 20 MB transmission stays under 4x the file size at peak', () => {
    const result = withinFourTimes('orders', 20 * 1000 * 1000);
    expect(result.documents).toBe(result.messages);
    expect(result.records).toBe(23 * (result.messages as number) + 2);
  });

  it('untrusted input: REQ-GRM-005 legal 64 KB segments of release pairs, headers kept, stay under 4x at peak', () => {
    const result = withinFourTimes('release', 18 * 1000 * 1000);
    expect(result.interchanges).toBeGreaterThan(250);
  });

  it('REQ-GRM-005 60,000-character values with every record kept stay under 4x at peak', () => {
    const result = withinFourTimes('long', 17 * 1000 * 1000);
    expect(result.kept).toBe(result.records);
    expect(result.documents).toBe(result.messages);
  });
});
