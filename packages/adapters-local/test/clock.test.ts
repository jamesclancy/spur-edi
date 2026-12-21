import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/index.ts';

describe('REQ-CON-006 TestClock', () => {
  it('REQ-CON-006 starts at the given time and moves only when told', () => {
    const clock = new TestClock('2026-12-21T12:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-12-21T12:00:00.000Z');
    clock.advanceSeconds(90);
    expect(clock.now().toISOString()).toBe('2026-12-21T12:01:30.000Z');
    clock.advance(500);
    expect(clock.now().toISOString()).toBe('2026-12-21T12:01:30.500Z');
    clock.set(new Date('2027-01-01T00:00:00.000Z'));
    expect(clock.now().toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('REQ-CON-006 rejects moving backwards and invalid times', () => {
    const clock = new TestClock();
    expect(() => clock.advance(-1)).toThrow(expect.objectContaining({ name: 'SpurError' }));
    expect(() => clock.set('not a date')).toThrow(expect.objectContaining({ name: 'SpurError' }));
  });
});
