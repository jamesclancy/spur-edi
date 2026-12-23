import { describe, expect, it } from 'vitest';
import { g2Evidence } from '../src/evidence.ts';
import { renderReport } from '../src/report.ts';
import { breakdown, runBenchmark } from '../src/runner.ts';
import { benchResultSchema } from '../src/schema.ts';
import { stats } from '../src/stats.ts';
import { ARM64, CHILD, CONFIG, X64 } from './fixtures.ts';

const fixed =
  (cappedBy: 'child-process' | 'lambda' | 'none' = 'child-process') =>
  async () => ({
    result: CHILD,
    cappedBy,
  });
const now = () => new Date('2026-12-23T08:00:00Z');

describe('WP-207 G2 evidence rule', () => {
  it('Q-229 AC8 an arm64 run capped at 1,024 MiB in a child process is accepted', () => {
    expect(g2Evidence(ARM64, CONFIG, CHILD, 'child-process')).toEqual({
      evidence: true,
      reasons: [],
    });
  });

  it('Q-229 AC8 a 1,024 MB arm64 Lambda is accepted', () => {
    const lambda = { ...ARM64, lambdaMemoryMb: 1024 };
    expect(g2Evidence(lambda, CONFIG, CHILD, 'lambda').evidence).toBe(true);
  });

  it('Q-229 AC8 x64, an uncapped or other cap, a cap passed or another line count are rejected, with reasons', () => {
    expect(g2Evidence(X64, CONFIG, CHILD, 'child-process').reasons).toEqual([
      'The architecture is x64, not arm64',
    ]);
    expect(g2Evidence(ARM64, CONFIG, CHILD, 'none').reasons).toEqual([
      'The measured process was not capped at 1024 MiB',
    ]);
    expect(
      g2Evidence(ARM64, { ...CONFIG, memoryCapMiB: 2048 }, CHILD, 'child-process').evidence,
    ).toBe(false);
    expect(g2Evidence({ ...ARM64, lambdaMemoryMb: 2048 }, CONFIG, CHILD, 'lambda').evidence).toBe(
      false,
    );
    const big = { ...CHILD, peakRssBytes: 1100 * 1024 * 1024 };
    expect(g2Evidence(ARM64, CONFIG, big, 'child-process').reasons).toEqual([
      'The measured process passed 1024 MiB of resident memory',
    ]);
    expect(g2Evidence(ARM64, { ...CONFIG, lines: 10 }, CHILD, 'child-process').reasons).toEqual([
      'The order has 10 lines, not 1,000',
    ]);
  });
});

describe('WP-207 report', () => {
  it('REQ-SCR-014 AC7 gives p50, p95 and max, machine, Node, cap and a miss as a miss', async () => {
    const result = await runBenchmark(CONFIG, { launch: fixed(), machine: X64, now });
    expect(benchResultSchema.parse(result)).toEqual(result);
    expect(result.budget).toEqual({ budgetMs: 300, p95Ms: 320, met: false });
    const md = renderReport(result);
    expect(md).toContain('**Missed**: p95 320.0 ms is not under 300 ms.');
    expect(md).toContain('**Not G2 evidence.** The architecture is x64, not arm64.');
    expect(md).toContain('decides D-05 is WP-610 (P6), on a 1,024 MB arm64 Lambda (Q-251)');
    expect(md).toContain('## Where the section 10 time goes (estimate)');
    expect(md).toContain('can be negative');
    expect(md).toContain('VmHWM, whole process');
    expect(md).toContain('| Node.js | v24.0.0 |');
    expect(md).toContain('| Memory cap | 1024 MiB (child-process) |');
    expect(md).toContain(
      '| **section 10 example (REQ-SCR-014)** | 3 | 200.0 ms | 320.0 ms | 321.0 ms |',
    );
    expect(md).toContain('| Path lookups and field reads | 75.0 ms |');
  });

  it('REQ-SCR-014 AC7 AC8 a met budget on accepted arm64 says so', async () => {
    const quick = { ...CHILD, scenarios: { ...CHILD.scenarios, section10: stats([100, 120]) } };
    const result = await runBenchmark(CONFIG, {
      launch: async () => ({ result: quick, cappedBy: 'child-process' }),
      machine: { ...ARM64, lambdaMemoryMb: 1024 },
      now,
    });
    const md = renderReport(result);
    expect(md).toContain('**Met**: p95 120.0 ms is under 300 ms.');
    expect(md).toContain('**G2 evidence: yes**');
    expect(md).toContain('| Lambda memory | 1024 MB |');
  });

  it('AC7 the breakdown is the scenario differences', () => {
    expect(breakdown(CHILD)).toEqual({
      openMs: 50,
      fixedMs: 15,
      inputMs: 10,
      pathLookupsMs: 75,
      treeWritesMs: 105,
      restMs: -5,
      serialiseMs: 4,
    });
  });

  it('AC7 stats are nearest-rank percentiles and refuse no times', () => {
    expect(stats([5, 1, 3, 2, 4])).toEqual({ runs: 5, p50Ms: 3, p95Ms: 5, maxMs: 5 });
    expect(() => stats([])).toThrow('No times');
  });
});
