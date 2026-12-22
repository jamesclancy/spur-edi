import { describe, expect, it } from 'vitest';
import { collectResponses } from '../src/context.ts';
import type { Symptom } from '../src/report.ts';
import { steppedClock } from './helpers.ts';

const timing = { responseTimeoutSeconds: 1, pollIntervalMs: 100, settleMs: 250 };

/** A check that returns the scripted results in turn, repeating the last one. */
const scripted = (...results: Symptom[][]) => {
  let i = 0;
  return async () => ({ mismatches: results[Math.min(i++, results.length - 1)] ?? [] });
};

describe('collectResponses (AC2, AC3, AC4)', () => {
  it('AC4 keeps collecting for the settle window after the expected set is complete', async () => {
    const clock = steppedClock();
    const result = await collectResponses(
      clock,
      timing,
      scripted(['missing confirmation'], [], [], ['unmatched confirmation']),
    );
    expect(result.mismatches).toEqual(['unmatched confirmation']);
    // One poll until complete, then 250 ms of settle window in 100 ms steps.
    expect(clock.slept).toEqual([100, 100, 100, 50]);
  });

  it('AC4 stops after the settle window when nothing else arrives', async () => {
    const clock = steppedClock();
    const result = await collectResponses(clock, timing, scripted([]));
    expect(result.mismatches).toEqual([]);
    expect(clock.slept).toEqual([100, 100, 50]);
  });

  it('AC2 reports what is still missing at the deadline', async () => {
    const clock = steppedClock();
    const result = await collectResponses(clock, timing, scripted(['missing CONTRL']));
    expect(result.mismatches).toEqual(['missing CONTRL']);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(1000);
  });

  it('AC3 the settle window never runs past the deadline', async () => {
    const clock = steppedClock();
    const late = { ...timing, settleMs: 10_000 };
    await collectResponses(clock, late, scripted(['missing 997'], ['missing 997'], []));
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(1000);
  });

  it('AC3 an early mismatch that is not a missing response does not hold the run to the deadline', async () => {
    const clock = steppedClock();
    const result = await collectResponses(clock, timing, scripted(['unexpected document']));
    expect(result.mismatches).toEqual(['unexpected document']);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(250);
  });

  it('AC4 a settle window of zero stops at the first complete check', async () => {
    const clock = steppedClock();
    await collectResponses(clock, { ...timing, settleMs: 0 }, scripted(['missing 855'], []));
    expect(clock.slept).toEqual([100]);
  });
});
