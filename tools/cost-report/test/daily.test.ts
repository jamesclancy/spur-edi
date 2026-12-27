import { describe, expect, it } from 'vitest';
import { type CostSources, main } from '../src/cli.ts';
import { dailyCostQuery, dayWindow, documentsParsedExpression } from '../src/query.ts';
import { renderDailyReport } from '../src/report.ts';

/** Fixture rows as Athena returns them (strings), and a `DocumentsParsed` sum. */
const ROWS = [
  { component: 'api', cost: '41.2500000000' },
  { component: 'search', cost: '96.1000000000' },
  { component: 'workers', cost: '112.6499999999' },
  { component: '(untagged)', cost: '0.0040000000' },
];

function run(argv: string[], sources?: Partial<CostSources>) {
  let out = '';
  let err = '';
  const calls: string[] = [];
  const made: string[] = [];
  const code = main(argv, {
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    sources: (region) => {
      made.push(region);
      return {
        query: async (sql, where) => {
          calls.push(`query ${where.workGroup} ${where.database}`);
          return sources?.query ? sources.query(sql, where) : ROWS;
        },
        documentsParsed: async (start, end) => {
          calls.push(`metric ${start.toISOString()} ${end.toISOString()}`);
          return sources?.documentsParsed ? sources.documentsParsed(start, end) : 1_250_000;
        },
      };
    },
  });
  return code.then((exit) => ({ exit, out, err, calls, made }));
}

describe('NFR-10 spur-cost daily', () => {
  it('NFR-10 WP-608c AC1 prints the cost per million documents and the breakdown by component exactly', async () => {
    const r = await run(['daily', '--env', 'staging', '--date', '2027-01-10']);
    expect(r.err).toBe('');
    expect(r.exit).toBe(0);
    expect(r.out).toBe(
      [
        'spur-cost daily: staging, 2027-01-10 (UTC)',
        'Documents parsed: 1,250,000',
        'Total cost: 250.00 USD',
        'Cost per million documents: 200.00 USD',
        '',
        'By spur:component:',
        '  workers       112.65 USD',
        '  search         96.10 USD',
        '  api            41.25 USD',
        '  (untagged)      0.00 USD',
        '',
      ].join('\n'),
    );
    expect(r.made).toEqual(['us-east-1']);
    expect(r.calls).toEqual([
      'query spur-staging-analytics spur_staging_analytics',
      'metric 2027-01-10T00:00:00.000Z 2027-01-11T00:00:00.000Z',
    ]);
  });

  it('NFR-10 WP-608c AC1 the total is exact decimal arithmetic, not floating point', () => {
    const text = renderDailyReport({
      env: 'test',
      date: '2027-01-10',
      documents: 3,
      rows: [
        { component: 'a', cost: '0.1' },
        { component: 'b', cost: '0.2' },
      ],
    });
    expect(text).toContain('Total cost: 0.30 USD');
    expect(text).toContain('Cost per million documents: 100000.00 USD');
  });

  it('NFR-10 WP-608c AC1 a day with no parsed documents has no unit cost and says so', async () => {
    const r = await run(['daily', '--env', 'test', '--date', '2027-01-10'], {
      documentsParsed: async () => 0,
    });
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Cost per million documents: n/a (no documents parsed)');
  });

  it('NFR-10 WP-608c --dry-run prints the Athena query and the metric query, and opens no AWS client', async () => {
    const r = await run(['daily', '--env', 'prod', '--date', '2027-02-01', '--dry-run']);
    expect(r.exit).toBe(0);
    expect(r.made).toEqual([]);
    expect(r.out).toContain('Workgroup: spur-prod-analytics');
    expect(r.out).toContain(dailyCostQuery({ env: 'prod', date: '2027-02-01' }));
    expect(r.out).toContain(documentsParsedExpression);
    expect(r.out).toContain('2027-02-01T00:00:00.000Z/2027-02-02T00:00:00.000Z');
  });

  it('NFR-10 WP-608c the query reads one day of one environment, grouped by spur:component, from the CUR table', () => {
    const sql = dailyCostQuery({ env: 'staging', date: '2027-01-10' });
    expect(sql).toContain('FROM "spur_staging_analytics"."cost_and_usage"');
    expect(sql).toContain("billing_period = '2027-01'");
    expect(sql).toContain("line_item_usage_start_date >= TIMESTAMP '2027-01-10 00:00:00'");
    expect(sql).toContain("line_item_usage_start_date < TIMESTAMP '2027-01-11 00:00:00'");
    expect(sql).toContain("element_at(resource_tags, 'user_spur_component')");
    expect(sql).toContain("element_at(resource_tags, 'user_spur_env') = 'staging'");
    expect(sql).toMatch(/GROUP BY 1/);
    expect(dayWindow('2027-12-31')).toEqual({
      start: new Date('2027-12-31T00:00:00Z'),
      end: new Date('2028-01-01T00:00:00Z'),
    });
  });

  it('NFR-10 WP-608c usage errors exit 2 and open no AWS client', async () => {
    for (const argv of [
      [],
      ['weekly', '--env', 'test', '--date', '2027-01-10'],
      ['daily', '--date', '2027-01-10'],
      ['daily', '--env', 'dev', '--date', '2027-01-10'],
      ['daily', '--env', 'test', '--date', '2027-02-30'],
      ['daily', '--env', 'test', '--date', "2027-01-10' OR 1=1"],
      ['daily', '--env', 'test', '--date', '2027-01-10', '--region', 'nowhere'],
      ['daily', '--env', 'test', '--date', '2027-01-10', '--bogus'],
    ]) {
      const r = await run(argv);
      expect({ argv, exit: r.exit }).toEqual({ argv, exit: 2 });
      expect(r.err).toMatch(/Usage: spur-cost daily/);
      expect(r.made).toEqual([]);
    }
  });

  it('NFR-10 WP-608c a malformed Athena row or a failed call exits 1 and prints no partial report', async () => {
    const bad = await run(['daily', '--env', 'test', '--date', '2027-01-10'], {
      query: async () => [{ component: 'api', cost: 'lots' }],
    });
    expect(bad.exit).toBe(1);
    expect(bad.out).toBe('');
    expect(bad.err).toMatch(/unexpected Athena row/);
    const failed = await run(['daily', '--env', 'test', '--date', '2027-01-10'], {
      documentsParsed: async () => {
        throw new Error('AccessDenied');
      },
    });
    expect(failed.exit).toBe(1);
    expect(failed.out).toBe('');
    expect(failed.err).toContain('AccessDenied');
  });
});
