import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/index.ts';
import type { AdapterCleanup, AdapterFactory } from './helpers.ts';

export interface ClockHarness {
  clock: Clock;
}

/** REQ-ARC-003 shared Clock suite (REQ-CON-006). */
export function describeClock(
  name: string,
  makeAdapter: AdapterFactory<ClockHarness>,
  cleanup: AdapterCleanup<ClockHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 Clock contract: ${name}`, () => {
    let h: ClockHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-CON-006 now returns a valid Date', () => {
      const now = h.clock.now();
      expect(now).toBeInstanceOf(Date);
      expect(Number.isFinite(now.getTime())).toBe(true);
    });

    it('REQ-CON-006 now never goes backwards between calls', () => {
      let previous = h.clock.now().getTime();
      for (let i = 0; i < 100; i++) {
        const next = h.clock.now().getTime();
        expect(next).toBeGreaterThanOrEqual(previous);
        previous = next;
      }
    });

    it('REQ-CON-006 mutating a returned Date does not change the clock', () => {
      const first = h.clock.now();
      const time = first.getTime();
      first.setTime(0);
      expect(h.clock.now().getTime()).toBeGreaterThanOrEqual(time);
    });
  });
}
