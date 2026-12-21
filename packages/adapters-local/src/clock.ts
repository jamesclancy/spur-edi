import { SpurError } from '@spur/domain';
import type { Clock } from '@spur/ports';

/** Wall clock. With TestClock, the only place outside tests that reads the time (REQ-CON-006). */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/** A settable clock for tests. Time moves only when `set` or `advance` is called. */
export class TestClock implements Clock {
  #ms: number;

  constructor(start: Date | string = '2026-01-01T00:00:00.000Z') {
    this.#ms = TestClock.#toMs(start);
  }

  now(): Date {
    return new Date(this.#ms);
  }

  set(time: Date | string): void {
    this.#ms = TestClock.#toMs(time);
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new SpurError('INTERNAL', 'TestClock can only move forward', { details: { ms } });
    }
    this.#ms += ms;
  }

  advanceSeconds(seconds: number): void {
    this.advance(seconds * 1000);
  }

  static #toMs(time: Date | string): number {
    const ms = new Date(time).getTime();
    if (!Number.isFinite(ms)) throw new SpurError('INTERNAL', 'TestClock needs a valid time');
    return ms;
  }
}
