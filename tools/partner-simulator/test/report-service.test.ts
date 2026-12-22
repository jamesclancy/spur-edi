import { describe, expect, it } from 'vitest';
import { formatReport, mismatchCount, type RunReport } from '../src/report.ts';

describe('run report (AC9)', () => {
  it('AC9 groups repeated symptoms and counts mismatches', () => {
    const report: RunReport = {
      seed: '1',
      startedAt: '2026-12-21T00:00:00.000Z',
      durationMs: 1500,
      ok: false,
      personas: [
        {
          persona: 'retailco',
          scenarios: [
            {
              scenario: 's',
              sent: 2,
              expected: 4,
              received: 2,
              mismatches: ['missing CONTRL', 'missing CONTRL', 'missing INVOIC'],
              durationMs: 1000,
            },
          ],
        },
      ],
    };
    expect(mismatchCount(report)).toBe(3);
    const text = formatReport(report);
    expect(text).toContain('retailco / s / missing CONTRL (x2)\n');
    expect(text).toContain('3 mismatches in 1.5s');
    const one = {
      ...report,
      personas: [
        {
          ...report.personas[0],
          persona: 'retailco' as const,
          scenarios: [
            {
              ...report.personas[0]?.scenarios[0],
              scenario: 's',
              sent: 1,
              expected: 1,
              received: 0,
              durationMs: 1,
              mismatches: ['missing CONTRL' as const],
            },
          ],
        },
      ],
    };
    expect(formatReport(one)).toContain('1 mismatch in');
    expect(formatReport({ ...report, ok: true, personas: [] })).toContain(
      'all personas passed in 1.5s',
    );
  });
});
