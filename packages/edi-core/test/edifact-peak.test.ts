// True peak memory of the EDIFACT tokenizer (REQ-GRM-005: under four times the file size). Each
// case runs in a fresh node process (test/edifact-peak-child.ts) under a --max-old-space-size of
// the heap in use after setup plus three times the input; the input bytes themselves live outside
// the V8 heap and make the fourth. The case passes when tokenizing and reading every record
// completes within that limit, so a short-lived spike fails it just as retained memory does. The
// envelope store keeps its tables in array buffers, which the limit does not cover: a first run
// without a limit measures them and the bounded run's limit is lowered by as much (WP-117).
// biome-ignore lint/style/noRestrictedImports: a test harness that runs a case in a fresh node process to measure peak heap; no I/O in the codec itself (REQ-CON-002).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENVELOPE_COSTS } from '../src/codecs/edifact/envelope.ts';
import { type PeakCase, peakInput, TINY_BYTES } from './edifact-peak-cases.ts';
import { ordersDoc } from './grammar.ts';

const CHILD = fileURLToPath(new URL('./edifact-peak-child.ts', import.meta.url));
const MIB = 1024 * 1024;
const doc = JSON.stringify(ordersDoc);

interface ChildResult {
  baseline: number;
  bytes: number;
  records: number;
  issues: number;
  stored: number;
  retained: number;
  interchanges: number;
  messages: number;
}

function child(name: PeakCase, size: number, limitMib?: number) {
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
  return spawnSync(command as string, args, {
    input: doc,
    encoding: 'utf8',
    env,
    maxBuffer: 16 * MIB,
  });
}

/** Heap in use after setup, the same for every case: the input bytes live outside the heap. */
let baseline: number | undefined;

/** Runs case `name` without a limit; returns its result. */
function unbounded(name: PeakCase, size: number): ChildResult {
  const free = child(name, size);
  expect(free.status, free.stderr.slice(-2000)).toBe(0);
  return JSON.parse(free.stdout) as ChildResult;
}

/**
 * Runs case `name` under the heap after setup plus `factor` times its input, less the array
 * buffers the envelope store keeps; returns its result.
 */
function withinFourTimes(name: PeakCase, size: number, factor = 3): ChildResult {
  baseline ??= unbounded('orders', 1).baseline;
  const bytes = peakInput(name, size).length;
  const { stored } = unbounded(name, size);
  const limit = Math.ceil(baseline / MIB) + Math.floor((factor * bytes - stored) / MIB);
  const bounded = child(name, size, limit);
  expect(bounded.status, `${name} needs more than ${limit} MiB of heap`).toBe(0);
  const result = JSON.parse(bounded.stdout) as ChildResult;
  expect(result.bytes).toBe(bytes);
  return result;
}

describe('untrusted input: peak memory', { timeout: 120_000 }, () => {
  it('untrusted input: REQ-GRM-005 a valid interchange of 10,000 ORDERS stays under 4x the input at peak', () => {
    expect(withinFourTimes('orders', 10_000)).toMatchObject({ records: 80_000, issues: 0 });
  });

  it('untrusted input: REQ-GRM-005 30,000 well-formed empty interchanges stay under 4x the input at peak', () => {
    withinFourTimes('interchanges', 30_000);
  });

  it('untrusted input: REQ-GRM-005 30,000 well-formed empty groups stay under 4x the input at peak', () => {
    withinFourTimes('groups', 30_000);
  });

  it('untrusted input: REQ-GRM-005 300,000 bare UNH stay under 4x the input at peak', () => {
    withinFourTimes('unh', 300_000);
  });

  it('untrusted input: REQ-GRM-005 a legal 900 KB segment of release pairs stays under 4x the input at peak', () => {
    expect(withinFourTimes('release', 450_000)).toMatchObject({ records: 3, issues: 0 });
  });

  it('REQ-GRM-005 Q-191 Q-198 a 16 MiB file of tiny interchanges stays under 3x the input in heap growth while tokenizing', () => {
    // WP-117 AC2: heap growth plus the store's array buffers stay under three times the input, so
    // with the input bytes the four times bound holds. Three runs of a 16 MiB input: the explicit
    // describe timeout covers CI, about 5x slower than a workstation.
    const n = Math.ceil((16 * MIB) / TINY_BYTES);
    const result = withinFourTimes('tiny', n);
    expect(result).toMatchObject({ issues: 0, interchanges: n, messages: n, records: 3 * n });
  });
});

describe('WP-117 envelope store costs', { timeout: 120_000 }, () => {
  /**
   * Bytes of array buffers one more unit of case `name` keeps, between `n` and `2n` units, so the
   * last partly filled chunk counts; and the heap the `2n` run keeps beside them, with only the
   * interchange and message lists held.
   */
  function perUnit(name: PeakCase, n: number): { stored: number; heap: number } {
    const small = unbounded(name, n);
    const large = unbounded(name, 2 * n);
    return { stored: (large.stored - small.stored) / n, heap: large.retained - large.stored };
  }

  it('REQ-GRM-005 Q-198 measured store costs stay within ENVELOPE_COSTS', () => {
    // Every count inside the budget, so every entry is kept.
    const tiny = perUnit('tiny', 10_000);
    const unh = perUnit('unh', 15_000);
    const groups = perUnit('groups', 12_000);
    expect(tiny.stored).toBeLessThanOrEqual(ENVELOPE_COSTS.interchange + ENVELOPE_COSTS.message);
    expect(unh.stored).toBeLessThanOrEqual(ENVELOPE_COSTS.message);
    expect(groups.stored).toBeLessThanOrEqual(ENVELOPE_COSTS.group);
    // No heap object per entry: what the heap keeps does not grow with the entries (20,000 to
    // 30,000 of them here), beyond compiled code and the capped issue list.
    for (const { heap } of [tiny, unh, groups]) expect(heap).toBeLessThan(2 * MIB);
  });
});
