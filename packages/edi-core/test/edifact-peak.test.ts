// True peak memory of the EDIFACT tokenizer (REQ-GRM-005: under four times the file size). Each
// case runs in a fresh node process (test/edifact-peak-child.ts) under a --max-old-space-size of
// the heap in use after setup plus three times the input; the input bytes themselves live outside
// the V8 heap and make the fourth. The case passes when tokenizing and reading every record
// completes within that limit, so a short-lived spike fails it just as retained memory does.
// biome-ignore lint/style/noRestrictedImports: a test harness that runs a case in a fresh node process to measure peak heap; no I/O in the codec itself (REQ-CON-002).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ordersDoc } from './grammar.ts';

const CHILD = fileURLToPath(new URL('./edifact-peak-child.ts', import.meta.url));
const MIB = 1024 * 1024;
const doc = JSON.stringify(ordersDoc);

interface ChildResult {
  baseline: number;
  bytes: number;
  records: number;
  issues: number;
}

function child(name: string, size: number, limitMib?: number) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return spawnSync(
    process.execPath,
    [
      '--expose-gc',
      '--max-semi-space-size=1',
      ...(limitMib === undefined ? [] : [`--max-old-space-size=${limitMib}`]),
      CHILD,
      name,
      String(size),
    ],
    { input: doc, encoding: 'utf8', env, maxBuffer: 16 * MIB },
  );
}

/** Runs case `name` under the heap after setup plus three times its input; returns its result. */
function withinFourTimes(name: string, size: number): ChildResult {
  const free = child(name, size);
  expect(free.status, free.stderr.slice(-2000)).toBe(0);
  const measured = JSON.parse(free.stdout) as ChildResult;
  const limit = Math.ceil(measured.baseline / MIB) + Math.ceil((3 * measured.bytes) / MIB);
  const bounded = child(name, size, limit);
  expect(bounded.status, `${name} needs more than ${limit} MiB of heap`).toBe(0);
  return JSON.parse(bounded.stdout) as ChildResult;
}

describe('untrusted input: peak memory', { timeout: 120_000 }, () => {
  it('untrusted input: REQ-GRM-005 a valid interchange of 40,000 ORDERS stays under 4x the input at peak', () => {
    expect(withinFourTimes('orders', 40_000)).toMatchObject({ records: 320_000, issues: 0 });
  });

  it('untrusted input: REQ-GRM-005 100,000 well-formed empty interchanges stay under 4x the input at peak', () => {
    withinFourTimes('interchanges', 100_000);
  });

  it('untrusted input: REQ-GRM-005 200,000 UNB without UNZ stay under 4x the input at peak', () => {
    withinFourTimes('unb', 200_000);
  });

  it('untrusted input: REQ-GRM-005 100,000 well-formed empty groups stay under 4x the input at peak', () => {
    withinFourTimes('groups', 100_000);
  });

  it('untrusted input: REQ-GRM-005 1,000,000 bare UNG stay under 4x the input at peak', () => {
    withinFourTimes('ung', 1_000_000);
  });

  it('untrusted input: REQ-GRM-005 1,000,000 bare UNH stay under 4x the input at peak', () => {
    withinFourTimes('unh', 1_000_000);
  });

  it('untrusted input: REQ-GRM-005 a legal 900 KB segment of release pairs stays under 4x the input at peak', () => {
    expect(withinFourTimes('release', 450_000)).toMatchObject({ records: 3, issues: 0 });
  });
});
