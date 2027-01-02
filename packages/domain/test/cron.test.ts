import { describe, expect, it } from 'vitest';
import { cronProblem, MAX_CRON_LENGTH, parseCron } from '../src/index.ts';

describe('WP-855 REQ-CH-002 cron checks', () => {
  it('AC2 refuses text no scheduler can run, naming the field and never the value', () => {
    for (const scheduler of ['node-cron', 'eventbridge'] as const) {
      expect(cronProblem('every 5 minutes', scheduler)).toMatch(/needs five fields/);
      expect(cronProblem('60 * * * *', scheduler)).toBe('invalid minute field');
      expect(cronProblem('0 0 L * *', scheduler)).toBe('invalid day of month field');
      expect(cronProblem('@daily', scheduler)).toMatch(/needs five fields/);
      expect(cronProblem(`${'0,'.repeat(MAX_CRON_LENGTH)}0 * * * *`, scheduler)).toMatch(/longer/);
      expect(cronProblem('*/5 * * * *', scheduler)).toBeUndefined();
      expect(cronProblem('0 6 * * mon-fri', scheduler)).toBeUndefined();
    }
  });

  it('AC2 refuses dates that never come and separators other than spaces', () => {
    for (const scheduler of ['node-cron', 'eventbridge'] as const) {
      for (const cron of ['0 0 31 2 *', '0 0 30-31 feb *', '0 0 31 4,6 *']) {
        expect(cronProblem(cron, scheduler), cron).toMatch(/never occurs/);
      }
      for (const cron of ['0 0 29 2 *', '0 0 31 4,5 *', '0 0 28-31 2 *', ' 0  0 * * * ']) {
        expect(cronProblem(cron, scheduler), cron).toBeUndefined();
      }
      for (const cron of ['*/5\t* * * *', '*/5 * * * *\n', '*/5\u00a0* * * *']) {
        expect(cronProblem(cron, scheduler), cron).toBeDefined();
      }
    }
  });

  it('AC3 seconds and both day fields run on node-cron but not on EventBridge Scheduler', () => {
    expect(cronProblem('* * * * * *', 'node-cron')).toBeUndefined();
    expect(cronProblem('* * * * * *', 'eventbridge')).toMatch(/exactly five fields/);
    expect(cronProblem('0 0 1 * 1', 'node-cron')).toBeUndefined();
    expect(cronProblem('0 0 1 * 1', 'eventbridge')).toMatch(/both the day of month/);
  });

  it('AC2 reads the values of each field, with 7 as Sunday', () => {
    const parsed = parseCron('*/30 5 1,15 jan 7');
    if ('problem' in parsed) throw new Error(parsed.problem);
    expect([...parsed.ok.minutes]).toEqual([0, 30]);
    expect([...parsed.ok.days]).toEqual([1, 15]);
    expect([...parsed.ok.months]).toEqual([1]);
    expect([...parsed.ok.weekdays]).toEqual([0]);
    expect(parsed.ok.seconds).toBeUndefined();
  });
});
