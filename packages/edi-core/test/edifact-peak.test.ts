// True peak memory of the EDIFACT tokenizer (REQ-GRM-005: under four times the file size). Each
// case runs in a fresh node process (test/edifact-peak-child.ts) under a --max-old-space-size of
// the heap in use after setup plus three times the input; the input bytes themselves live outside
// the V8 heap and make the fourth. The case passes when tokenizing and reading every record
// completes within that limit, so a short-lived spike fails it just as retained memory does.
// biome-ignore lint/style/noRestrictedImports: a test harness that runs a case in a fresh node process to measure peak heap; no I/O in the codec itself (REQ-CON-002).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PEAK_CASES, type PeakCase } from './edifact-peak-cases.ts';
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

function child(name: PeakCase, size: number, limitMib?: number) {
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

/** Heap in use after setup, the same for every case: the input bytes live outside the heap. */
let baseline: number | undefined;

/** Runs case `name` under the heap after setup plus three times its input; returns its result. */
function withinFourTimes(name: PeakCase, size: number): ChildResult {
  if (baseline === undefined) {
    const free = child('orders', 1);
    expect(free.status, free.stderr.slice(-2000)).toBe(0);
    baseline = (JSON.parse(free.stdout) as ChildResult).baseline;
  }
  const bytes = PEAK_CASES[name](size).length;
  const limit = Math.ceil(baseline / MIB) + Math.ceil((3 * bytes) / MIB);
  const bounded = child(name, size, limit);
  expect(bounded.status, `${name} needs more than ${limit} MiB of heap`).toBe(0);
  const result = JSON.parse(bounded.stdout) as ChildResult;
  expect(result.bytes).toBe(bytes);
  return result;
}

describe('untrusted input: peak memory', { timeout: 120_000 }, () => {
  it('untrusted input: REQ-GRM-005 a valid interchange of 20,000 ORDERS stays under 4x the input at peak', () => {
    expect(withinFourTimes('orders', 20_000)).toMatchObject({ records: 160_000, issues: 0 });
  });

  it('untrusted input: REQ-GRM-005 50,000 well-formed empty interchanges stay under 4x the input at peak', () => {
    withinFourTimes('interchanges', 50_000);
  });

  it('untrusted input: REQ-GRM-005 100,000 UNB without UNZ stay under 4x the input at peak', () => {
    withinFourTimes('unb', 100_000);
  });

  it('untrusted input: REQ-GRM-005 50,000 well-formed empty groups stay under 4x the input at peak', () => {
    withinFourTimes('groups', 50_000);
  });

  it('untrusted input: REQ-GRM-005 500,000 bare UNG stay under 4x the input at peak', () => {
    withinFourTimes('ung', 500_000);
  });

  it('untrusted input: REQ-GRM-005 500,000 bare UNH stay under 4x the input at peak', () => {
    withinFourTimes('unh', 500_000);
  });

  it('untrusted input: REQ-GRM-005 a legal 900 KB segment of release pairs stays under 4x the input at peak', () => {
    expect(withinFourTimes('release', 450_000)).toMatchObject({ records: 3, issues: 0 });
  });
});
