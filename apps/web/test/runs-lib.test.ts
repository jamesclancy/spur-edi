import { describe, expect, it } from 'vitest';
import { formatDuration, runFilterFrom } from '../src/lib/runs';

const NOW = new Date('2026-12-21T12:00:00.000Z');

describe('runs filter and duration', () => {
  it('REQ-WEB-005 reads the run filter from the URL and drops invalid values', () => {
    expect(
      runFilterFrom(
        new URLSearchParams('status=RUNNING,NOPE&trigger=RETRY,MANUAL&routeId=r1&range=7d'),
        NOW,
      ),
    ).toEqual({
      from: '2026-12-14T12:00:00.000Z',
      to: '2026-12-21T12:00:00.000Z',
      status: ['RUNNING'],
      trigger: ['RETRY', 'MANUAL'],
      routeId: 'r1',
    });
    expect(runFilterFrom(new URLSearchParams('status=NOPE&routeId=%20'), NOW)).toEqual({
      from: '2026-12-20T12:00:00.000Z',
      to: '2026-12-21T12:00:00.000Z',
    });
  });

  it('section 14 Runs duration reads as hours, minutes or seconds, or running', () => {
    const start = '2026-12-21T08:00:00.000Z';
    expect(formatDuration(start, null)).toBe('running');
    expect(formatDuration(start, '2026-12-21T08:00:42.000Z')).toBe('42s');
    expect(formatDuration(start, '2026-12-21T08:10:05.000Z')).toBe('10m 5s');
    expect(formatDuration(start, '2026-12-21T10:30:00.000Z')).toBe('2h 30m');
    expect(formatDuration(start, '2026-12-21T07:00:00.000Z')).toBe('0s');
  });
});
