import type { Artifact, Run } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { lineage } from '../src/report/latency.ts';
import { parseMetricExport } from '../src/report/metrics.ts';
import { evaluate, type ReportInput, renderReport, reportFileName } from '../src/report/report.ts';
import { parseIntakeSummary, parseQuerySummary } from '../src/report/summary.ts';

const T = '01940000-0000-7000-8000-00000000000a';
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 26, 0, 0, seconds)).toISOString();

function art(id: string, fields: Partial<Artifact>): Artifact {
  return {
    tenantId: T,
    id,
    kind: 'file',
    direction: 'in',
    stage: 'received',
    status: 'ok',
    test: false,
    runId: `run-${id}`,
    parentIds: [],
    attempt: 0,
    ackState: 'none',
    version: 1,
    createdAt: at(0),
    updatedAt: at(0),
    ...fields,
  };
}

/** Inbound file i, received at `in` seconds, and its outbound file sent at `sent` seconds. */
function pair(i: number, inS: number, sentS: number, extra: Partial<Artifact> = {}): Artifact[] {
  const doc = art(`d${i}`, {
    kind: 'document',
    stage: 'translated',
    parentIds: [`i${i}`],
    updatedAt: at(inS + 1),
  });
  return [
    art(`i${i}`, { createdAt: at(inS), updatedAt: at(inS) }),
    doc,
    art(`o${i}`, {
      direction: 'out',
      stage: 'sent',
      parentIds: [`d${i}`],
      createdAt: at(inS + 2),
      updatedAt: at(sentS),
      ...extra,
    }),
  ];
}

const runs = new Map<string, Pick<Run, 'trigger'>>();

/** An intake summary as `spur-load --summary` writes it (only the parts the report reads). */
const intake = (seconds: number, sent: number, errors = 0) =>
  parseIntakeSummary(
    {
      kind: 'intake',
      targetRate: 1000,
      filesSent: sent,
      errors,
      elapsedSeconds: seconds,
      latencyMs: { p50: 5, p95: 9, p99: 12, max: 20 },
    },
    'fixture',
  );

const stat = (p95: number) => ({ count: 10, p50: p95 / 2, p95, p99: p95, max: p95 });
const queries = (listP95?: number, searchP95?: number, errors = 0) =>
  parseQuerySummary(
    {
      kind: 'queries',
      targetRate: 20,
      requests: 100,
      errors,
      elapsedSeconds: 5,
      latencyMs: {
        ...(listP95 === undefined ? {} : { list: stat(listP95) }),
        ...(searchP95 === undefined ? {} : { search: stat(searchP95) }),
        stats: stat(120),
      },
    },
    'fixture',
  );

const base: ReportInput = {
  target: 'aws',
  env: 'staging',
  machine: 'load host c7g.4xlarge',
  generatedAt: at(0),
  window: { from: at(0), to: at(3600) },
};
const verdict = (input: ReportInput, id: string) => evaluate(input).find((r) => r.id === id);

describe('NFR-03 receive-to-sent latency (AC3)', () => {
  it('NFR-03 AC3 p50, p95 and p99 come exactly from the fixture artifacts', () => {
    // 100 files; file i takes i + 1 seconds from receive to sent.
    const artifacts = Array.from({ length: 100 }, (_, i) => pair(i, i, 2 * i + 1)).flat();
    const result = lineage(artifacts, runs);
    expect(result).toMatchObject({ inboundFiles: 100, sentFiles: 100, missing: [], merged: 0 });
    const input = { ...base, lineage: result };
    // p95 95 s is over the 30 s target.
    expect(evaluate(input).find((r) => r.id === 'NFR-03')).toMatchObject({
      verdict: 'fail',
      values: { count: 100, p50: 50_000, p95: 95_000, p99: 99_000, max: 100_000 },
    });
  });

  it('NFR-03 AC3 schedule wait is left out: a scheduled outbound run starts timing when its documents were ready', () => {
    const artifacts = [
      ...pair(1, 0, 10),
      // Its documents were ready at 2 s; the scheduled flush made the file at 600 s, sent at 605 s.
      ...pair(2, 1, 605, { runId: 'flush-run', createdAt: at(600) }),
    ];
    const scheduled = new Map([['flush-run', { trigger: 'schedule' as const }]]);
    const result = lineage(artifacts, scheduled);
    const byOut = Object.fromEntries(result.timings.map((t) => [t.outboundId, t]));
    expect(byOut.o1).toMatchObject({ scheduleWaitMs: 0, latencyMs: 10_000 });
    // 605 - 1 = 604 s end to end, of which 600 - 2 = 598 s waited for the schedule.
    expect(byOut.o2).toMatchObject({ scheduleWaitMs: 598_000, latencyMs: 6_000 });
  });

  it('NFR-03 AC3 a merged outbound file (more than one inbound file) is not an NFR-03 sample', () => {
    const artifacts = [
      ...pair(1, 0, 5),
      art('i2', { createdAt: at(1) }),
      art('d2', { kind: 'document', parentIds: ['i2'] }),
      art('o2', { direction: 'out', stage: 'sent', parentIds: ['d1', 'd2'], updatedAt: at(9) }),
    ];
    const result = lineage(artifacts, runs);
    expect(result).toMatchObject({ inboundFiles: 2, sentFiles: 2, merged: 1, missing: [] });
    expect(result.timings.map((t) => t.outboundId)).toEqual(['o1']);
  });

  it('NFR-03 AC3 chunk files are not inbound files, and an unsent outbound file is missing', () => {
    const artifacts = [
      ...pair(1, 0, 5),
      art('c1', { parentIds: ['i1'] }),
      ...pair(2, 0, 5, { stage: 'enveloped', status: 'error' }),
    ];
    const result = lineage(artifacts, runs);
    expect(result).toMatchObject({ inboundFiles: 2, sentFiles: 1, missing: ['i2'] });
  });

  it.each([
    ['p95 at 30 s fails', 30_000, 30_000, 'fail'],
    ['p99 at 120 s fails', 1_000, 120_000, 'fail'],
    ['p95 under 30 s and p99 under 120 s pass', 29_999, 119_999, 'pass'],
  ])('NFR-03 AC3 section 16 targets: %s', (_name, p95Ms, p99Ms, expected) => {
    // 100 files: 98 at p95Ms and 2 at p99Ms, so the 95th is p95Ms and the 99th p99Ms.
    const artifacts = Array.from({ length: 100 }, (_, i) => {
      const ms = i < 98 ? p95Ms : p99Ms;
      return pair(i, 0, 0).map((a) =>
        a.id === `o${i}` ? { ...a, updatedAt: new Date(Date.parse(at(0)) + ms).toISOString() } : a,
      );
    }).flat();
    expect(verdict({ ...base, lineage: lineage(artifacts, runs) }, 'NFR-03')?.verdict).toBe(
      expected,
    );
  });

  it('NFR-03 AC3 no sample is not measured', () => {
    expect(verdict(base, 'NFR-03')?.verdict).toBe('not measured');
    expect(verdict({ ...base, lineage: lineage([], runs) }, 'NFR-03')?.verdict).toBe('fail');
  });
});

describe('NFR-02 peak intake (AC4)', () => {
  const sent = lineage(Array.from({ length: 3 }, (_, i) => pair(i, 0, 1)).flat(), runs);
  const passing: ReportInput = {
    ...base,
    lineage: sent,
    load: { burst: intake(900, 900_000) },
    dlq: { ingest: 0, process: 0, flush: 0, deliver: 0 },
  };

  it('NFR-02 AC4 1,000 files a second for 15 minutes, every file sent and no DLQ message passes', () => {
    expect(verdict(passing, 'NFR-02')).toMatchObject({ verdict: 'pass' });
  });

  it('NFR-02 AC4 any DLQ count above zero fails', () => {
    const r = verdict({ ...passing, dlq: { ingest: 0, deliver: 1 } }, 'NFR-02');
    expect(r).toMatchObject({ verdict: 'fail' });
    expect(r?.notes).toContain('DLQ messages: deliver 1');
  });

  it('NFR-02 AC4 any sent file missing fails', () => {
    const missing = lineage([...pair(1, 0, 1), ...pair(2, 0, 1, { stage: 'enveloped' })], runs);
    const r = verdict({ ...passing, lineage: missing }, 'NFR-02');
    expect(r).toMatchObject({ verdict: 'fail' });
    expect(r?.notes).toContain('1 of 2 inbound files not sent');
  });

  it('NFR-02 AC4 no DLQ counts, no artifacts, a short run, a low rate or a failed request fail', () => {
    const { dlq: _dlq, ...noDlq } = passing;
    const { lineage: _lineage, ...noLineage } = passing;
    const failedRequest = intake(900, 900_000, 1);
    for (const input of [
      noDlq,
      noLineage,
      { ...passing, load: { burst: intake(600, 600_000) } },
      { ...passing, load: { burst: intake(900, 899_000) } },
      { ...passing, load: { burst: failedRequest } },
    ]) {
      expect(verdict(input, 'NFR-02')?.verdict).toBe('fail');
    }
    expect(verdict(base, 'NFR-02')?.verdict).toBe('not measured');
  });
});

describe('NFR-01, NFR-04, NFR-05, NFR-06 and NFR-11 against section 16 (AC3)', () => {
  it('NFR-01 AC3 10 million documents a day over 24 hours passes; a short run fails', () => {
    const day = { ...base, load: { steady: intake(86_400, 10_000_000) } };
    expect(verdict(day, 'NFR-01')?.verdict).toBe('pass');
    expect(verdict({ ...base, load: { steady: intake(30, 60) } }, 'NFR-01')?.verdict).toBe('fail');
    expect(verdict(base, 'NFR-01')?.verdict).toBe('not measured');
  });

  it('NFR-04 AC3 list and search p95 under 500 ms pass; either at 500 ms fails', () => {
    expect(verdict({ ...base, load: { queries: queries(499, 120) } }, 'NFR-04')).toMatchObject({
      verdict: 'pass',
      values: { list: 499, search: 120, stats: 120 },
    });
    expect(verdict({ ...base, load: { queries: queries(120, 500) } }, 'NFR-04')?.verdict).toBe(
      'fail',
    );
    expect(verdict({ ...base, load: { queries: queries() } }, 'NFR-04')?.verdict).toBe('fail');
    const failed = verdict({ ...base, load: { queries: queries(100, 100, 2) } }, 'NFR-04');
    expect(failed).toMatchObject({ verdict: 'fail', notes: '2 of 100 queries failed' });
  });

  it('NFR-05 AC3 NFR-11 AC3 metric exports: every period under the target passes', () => {
    const lag = parseMetricExport(
      { MetricDataResults: [{ Id: 'lag', Label: 'IndexLagSeconds', Values: [1.2, 4.9] }] },
      'lag.json',
    );
    expect(verdict({ ...base, indexLagP99Seconds: lag }, 'NFR-05')?.verdict).toBe('pass');
    expect(verdict({ ...base, indexLagP99Seconds: [5] }, 'NFR-05')?.verdict).toBe('fail');
    expect(verdict({ ...base, coldStartP95Ms: [900, 1_499] }, 'NFR-11')?.verdict).toBe('pass');
    expect(verdict({ ...base, coldStartP95Ms: [1_500] }, 'NFR-11')?.verdict).toBe('fail');
    expect(verdict({ ...base, coldStartP95Ms: [] }, 'NFR-11')?.verdict).toBe('fail');
    expect(() => parseMetricExport({ Values: [] }, 'bad.json')).toThrow(/bad\.json/);
  });

  it('NFR-06 AC3 the file at the cap sent and the one over the cap refused pass', () => {
    const ok = [
      { channel: 'folder', size: 'cap' as const, bytes: 10, outcome: 'sent' },
      { channel: 'folder', size: 'cap+1' as const, bytes: 11, outcome: 'FILE_TOO_LARGE' },
    ];
    expect(verdict({ ...base, fileSize: ok }, 'NFR-06')?.verdict).toBe('pass');
    const wrong = [ok[0], { ...ok[1], outcome: 'sent' }] as typeof ok;
    expect(verdict({ ...base, fileSize: wrong }, 'NFR-06')?.verdict).toBe('fail');
  });

  it('AC3 a summary that is not one is refused, naming the file only', () => {
    expect(() => parseIntakeSummary({ kind: 'queries' }, 'steady.json')).toThrow(
      'Not an intake summary: steady.json',
    );
    expect(() => parseQuerySummary({}, 'q.json')).toThrow('Not a query summary: q.json');
  });
});

describe('report target and evidence (AC7)', () => {
  it('AC7 a staging report names target and machine and is G6 evidence', () => {
    const text = renderReport({ ...base, load: { queries: queries(100, 100) } });
    expect(text).toContain('Target: aws (staging)');
    expect(text).toContain('Machine: load host c7g.4xlarge');
    expect(text).toContain('G6 evidence: yes');
    expect(text).toMatch(/\| NFR-04 \| .* \| pass \|/);
    expect(reportFileName(base)).toBe('load-staging-2026-12-26.md');
  });

  it('AC7 a report from the local stack is marked not G6 evidence', () => {
    const local: ReportInput = { ...base, target: 'local', machine: 'laptop' };
    delete local.env;
    const text = renderReport(local);
    expect(text).toContain('Target: local');
    expect(text).toContain('G6 evidence: no (not G6 evidence: only staging runs count, Q-690)');
    expect(reportFileName(local)).toBe('load-local-2026-12-26.md');
    // A test account run is not G6 evidence either.
    expect(renderReport({ ...base, env: 'test' })).toContain('G6 evidence: no');
  });

  it('AC7 the report lists DLQ counts and latencies', () => {
    const sent = lineage(pair(1, 0, 3), runs);
    const text = renderReport({ ...base, lineage: sent, dlq: { deliver: 2 } });
    expect(text).toContain('| deliver | 2 |');
    expect(text).toContain('p50 3000 ms, p95 3000 ms, p99 3000 ms');
  });
});
