import { SENT_EVENT_CODE } from '@spur/engine';
import type { Artifact, Run } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { SENT_EVENT } from '../src/commands.ts';
import { parseLoadOptions } from '../src/config.ts';
import {
  type FileTiming,
  type Lineage,
  LineageBuilder,
  type LineageDeps,
  lineageOf,
  summarize,
} from '../src/report/latency.ts';
import { parseMetricExport } from '../src/report/metrics.ts';
import {
  evaluate,
  type ReportInput,
  type RunEvidence,
  renderReport,
  reportFileName,
} from '../src/report/report.ts';
import { parseIntakeSummary, parseQuerySummary } from '../src/report/summary.ts';
import { runLoad } from '../src/run.ts';
import type { LoadTarget } from '../src/targets/types.ts';
import { simClock } from './sim-clock.ts';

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
    createdAt: at(inS + 1),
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
const WINDOW = { from: at(0), to: at(3600) };

/** The lineage of fixture artifacts over the test window; timings go to `timings` when given. */
const lineage = (
  artifacts: Artifact[],
  triggers = runs,
  timings?: FileTiming[],
  deps: Partial<LineageDeps> = {},
) =>
  lineageOf(
    artifacts,
    { runs: triggers, ...deps },
    { window: WINDOW, ...(timings === undefined ? {} : { onTiming: (t) => timings.push(t) }) },
  );

/** A run's evidence: the lineage over the test window. */
const run = (l: Lineage): RunEvidence => ({ window: WINDOW, lineage: l });

/** Lineage counts for `n` inbound files of which `missing` were not sent; no samples. */
const counts = (n: number, missing = 0): Lineage => ({
  latency: summarize([1_000]),
  inboundFiles: n,
  sentFiles: n - missing,
  missing,
  missingIds: [],
  merged: 0,
  sentEventMissing: 0,
});

/** An intake summary as `spur-load --summary` writes it (only the parts the report reads). */
const intake = (seconds: number, sent: number, errors = 0, sendWindowSeconds = seconds - 0.001) =>
  parseIntakeSummary(
    {
      kind: 'intake',
      targetRate: 1000,
      filesSent: sent,
      errors,
      elapsedSeconds: seconds + 0.05,
      plannedSeconds: seconds,
      sendWindowSeconds,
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
};
const verdict = (input: ReportInput, id: string) => evaluate(input).find((r) => r.id === id);

describe('NFR-03 receive-to-sent latency (AC3)', () => {
  it('NFR-03 AC3 p50, p95 and p99 come exactly from the fixture artifacts', async () => {
    // 100 files; file i takes i + 1 seconds from receive to sent.
    const artifacts = Array.from({ length: 100 }, (_, i) => pair(i, i, 2 * i + 1)).flat();
    const result = await lineage(artifacts);
    expect(result).toMatchObject({ inboundFiles: 100, sentFiles: 100, missing: 0, merged: 0 });
    expect(result.latency).toEqual({
      count: 100,
      p50: 50_000,
      p95: 95_000,
      p99: 99_000,
      max: 100_000,
    });
    // p95 95 s on the steady run is over the 30 s target.
    const r = verdict({ ...base, runs: { steady: run(result), burst: run(result) } }, 'NFR-03');
    expect(r).toMatchObject({
      verdict: 'fail',
      values: { steadyCount: 100, steadyP95: 95_000, burstCount: 100, burstP99: 99_000 },
    });
  });

  it('NFR-03 AC3 nearest rank, not rounding: 11 samples put p95 on the 11th and p50 on the 6th', async () => {
    // 0.95 x 11 = 10.45: nearest rank is the 11th sample, rounding would give the 10th.
    // 0.50 x 11 = 5.5: nearest rank is the 6th, rounding down would give the 5th.
    const artifacts = Array.from({ length: 11 }, (_, i) => pair(i, 0, i + 1)).flat();
    const { latency } = await lineage(artifacts);
    expect(latency).toEqual({ count: 11, p50: 6_000, p95: 11_000, p99: 11_000, max: 11_000 });
    // 0.99 x 60 = 59.4: the 60th sample, not the 59th.
    expect(summarize(Array.from({ length: 60 }, (_, i) => i + 1)).p99).toBe(60);
    expect(summarize([])).toEqual({ count: 0, p50: 0, p95: 0, p99: 0, max: 0 });
  });

  it('NFR-03 AC3 schedule wait is left out: a scheduled outbound run starts timing when its documents were ready', async () => {
    const artifacts = [
      ...pair(1, 0, 10),
      // Its documents were ready at 2 s; the scheduled flush made the file at 600 s, sent at 605 s.
      ...pair(2, 1, 605, { runId: 'flush-run', createdAt: at(600) }),
    ];
    const scheduled = new Map([['flush-run', { trigger: 'schedule' as const }]]);
    const timings: FileTiming[] = [];
    await lineage(artifacts, scheduled, timings);
    const byOut = Object.fromEntries(timings.map((t) => [t.outboundId, t]));
    expect(byOut.o1).toMatchObject({ scheduleWaitMs: 0, latencyMs: 10_000 });
    // 605 - 1 = 604 s end to end, of which 600 - 2 = 598 s waited for the schedule.
    expect(byOut.o2).toMatchObject({ scheduleWaitMs: 598_000, latencyMs: 6_000 });
  });

  it('NFR-03 AC3 Q-840 sent is the SENT event, the stage change to sent, not a later updatedAt', async () => {
    expect(SENT_EVENT).toBe(SENT_EVENT_CODE);
    // o1 was sent at 4 s and written again (an ack state change) at 500 s.
    const artifacts = [...pair(1, 0, 500), ...pair(2, 0, 7)];
    const timings: FileTiming[] = [];
    const result = await lineage(artifacts, runs, timings, {
      sentAt: async (id) => (id === 'o1' ? at(4) : undefined),
    });
    const byOut = Object.fromEntries(timings.map((t) => [t.outboundId, t]));
    expect(byOut.o1).toMatchObject({ sentAt: at(4), latencyMs: 4_000 });
    // Without an event, updatedAt: never earlier than the stage change, so never flattering.
    expect(byOut.o2).toMatchObject({ sentAt: at(7), latencyMs: 7_000 });
    expect(result.sentEventMissing).toBe(1);
  });

  it('NFR-03 AC3 a merged outbound file (more than one inbound file) is not an NFR-03 sample', async () => {
    const artifacts = [
      ...pair(1, 0, 5),
      art('i2', { createdAt: at(1) }),
      art('d2', { kind: 'document', parentIds: ['i2'], createdAt: at(1) }),
      art('o2', {
        direction: 'out',
        stage: 'sent',
        parentIds: ['d1', 'd2'],
        createdAt: at(3),
        updatedAt: at(9),
      }),
    ];
    const timings: FileTiming[] = [];
    const result = await lineage(artifacts, runs, timings);
    expect(result).toMatchObject({ inboundFiles: 2, sentFiles: 2, merged: 1, missing: 0 });
    expect(timings.map((t) => t.outboundId)).toEqual(['o1']);
  });

  it('NFR-03 AC3 chunk files are not inbound files, and an unsent outbound file is missing', async () => {
    const artifacts = [
      ...pair(1, 0, 5),
      art('c1', { parentIds: ['i1'] }),
      ...pair(2, 0, 5, { stage: 'enveloped', status: 'error' }),
    ];
    const result = await lineage(artifacts);
    expect(result).toMatchObject({ inboundFiles: 2, sentFiles: 1, missing: 1, missingIds: ['i2'] });
  });

  it('NFR-03 AC3 only inbound files created in the run window are its files and samples', async () => {
    // i1 is before the window; i2 is in it. Both are sent inside the window.
    const before = pair(1, -10, 5);
    const artifacts = [...before, ...pair(2, 0, 3)];
    const result = await lineage(artifacts);
    expect(result).toMatchObject({ inboundFiles: 1, sentFiles: 1, missing: 0 });
    expect(result.latency.count).toBe(1);
  });

  it('NFR-03 AC3 the lineage streams: it holds artifacts for the horizon only and reads older parents from tracking', async () => {
    const all = [...pair(1, 0, 400), ...pair(2, 100, 102)];
    const byId = new Map(all.map((a) => [a.id, a]));
    const reads: string[] = [];
    const timings: FileTiming[] = [];
    const builder = new LineageBuilder(
      {
        trigger: async () => undefined,
        sentAt: async () => undefined,
        artifact: async (id) => {
          reads.push(id);
          return byId.get(id) ?? null;
        },
      },
      { window: WINDOW, horizonMs: 60_000, onTiming: (t) => timings.push(t) },
    );
    // Oldest first, one page at a time. o1 is created at 300 s, after i1 and d1 left the horizon.
    const o1 = { ...(byId.get('o1') as Artifact), createdAt: at(300) };
    const pages = [
      [byId.get('i1'), byId.get('d1')],
      [byId.get('i2'), byId.get('d2'), byId.get('o2')],
      [o1],
    ] as Artifact[][];
    for (const page of pages) await builder.add(page);
    expect(builder.finish()).toMatchObject({ inboundFiles: 2, sentFiles: 2, missing: 0 });
    // Only the evicted parents were read back; i2 and d2 were still held for o2.
    expect(reads.sort()).toEqual(['d1', 'i1']);
    expect(timings.map((t) => [t.outboundId, t.latencyMs])).toEqual([
      ['o2', 2_000],
      ['o1', 400_000],
    ]);
  });

  it.each([
    ['steady p95 at 30 s fails', 30_000, 1_000, 'fail'],
    ['burst p99 at 120 s fails', 1_000, 120_000, 'fail'],
    ['steady p95 under 30 s and burst p99 under 120 s pass', 29_999, 119_999, 'pass'],
  ])('NFR-03 AC3 section 16 targets: %s', async (_name, steadyP95Ms, burstP99Ms, expected) => {
    // 100 files: 98 at the first latency and 2 at the second, so p95 is the first and p99 the second.
    const files = (firstMs: number, secondMs: number) =>
      Array.from({ length: 100 }, (_, i) => {
        const ms = i < 98 ? firstMs : secondMs;
        return pair(i, 0, 0).map((a) =>
          a.id === `o${i}`
            ? { ...a, updatedAt: new Date(Date.parse(at(0)) + ms).toISOString() }
            : a,
        );
      }).flat();
    // The steady run's p99 and the burst run's p95 are not judged: each run answers one target.
    const steady = await lineage(files(steadyP95Ms, 500_000));
    const burst = await lineage(files(100_000, burstP99Ms));
    const input = { ...base, runs: { steady: run(steady), burst: run(burst) } };
    expect(verdict(input, 'NFR-03')?.verdict).toBe(expected);
  });

  it('NFR-03 AC3 no run is not measured; a missing run or no sample fails', async () => {
    expect(verdict(base, 'NFR-03')?.verdict).toBe('not measured');
    const empty = run(await lineage([]));
    expect(verdict({ ...base, runs: { steady: empty, burst: empty } }, 'NFR-03')?.verdict).toBe(
      'fail',
    );
    const good = run(await lineage(pair(1, 0, 1)));
    const onlySteady = verdict({ ...base, runs: { steady: good } }, 'NFR-03');
    expect(onlySteady).toMatchObject({
      verdict: 'fail',
      notes: 'no burst run, so p99 was not judged',
    });
  });
});

describe('NFR-02 peak intake (AC4)', () => {
  const passing: ReportInput = {
    ...base,
    runs: { burst: run(counts(900_000)) },
    load: { burst: intake(900, 900_000) },
    dlq: { ingest: 0, process: 0, flush: 0, deliver: 0 },
  };

  it('NFR-02 AC4 1,000 files a second for 15 minutes, every file sent and no DLQ message passes', () => {
    expect(verdict(passing, 'NFR-02')).toMatchObject({ verdict: 'pass' });
  });

  it('NFR-02 AC4 a perfect run at --rate 1000 --duration 900 with 50 ms sends passes on a simulated clock', async () => {
    const clock = simClock();
    const target: LoadTarget = {
      send: () => clock.sleep(50),
      close: async () => undefined,
    };
    const o = parseLoadOptions({
      channel: 'folder',
      folder: '/unused',
      rate: 1000,
      duration: 900,
      lines: 1,
    });
    // One small file stands for each synthetic file: the timing is the subject, not the content.
    const bytes = Buffer.from('UNA');
    const file = (index: number) => ({ index, partner: 0, name: 'f', bytes });
    const deps = { target, now: clock.now, sleep: clock.sleep, file };
    const report = await clock.drive(runLoad(o, deps));
    // The last send ends 50 ms after the planned window: elapsed is just over 900 s.
    expect(report).toMatchObject({ filesSent: 900_000, errors: 0, plannedSeconds: 900 });
    expect(report.elapsedSeconds).toBeGreaterThan(900);
    expect(report.sendWindowSeconds).toBeLessThanOrEqual(900);
    const summary = parseIntakeSummary({ kind: 'intake', ...report }, 'burst');
    const r = verdict({ ...passing, load: { burst: summary } }, 'NFR-02');
    expect(r).toMatchObject({ verdict: 'pass', values: { rate: 1_000, seconds: 900 } });
  }, 300_000);

  it('NFR-02 AC4 sends that fell behind the plan are judged over the longer send window', () => {
    // All 900,000 files, but the last one only started at 960 s: 937.5 a second.
    const late = intake(900, 900_000, 0, 960);
    const r = verdict({ ...passing, load: { burst: late } }, 'NFR-02');
    expect(r).toMatchObject({ verdict: 'fail', notes: '937.5 a second' });
  });

  it('NFR-02 AC4 just under 1,000 a second fails', () => {
    const r = verdict({ ...passing, load: { burst: intake(900, 899_999) } }, 'NFR-02');
    expect(r?.verdict).toBe('fail');
    expect(r?.notes).toContain('a second');
  });

  it('NFR-02 AC4 any DLQ count above zero fails', () => {
    const r = verdict({ ...passing, dlq: { ingest: 0, deliver: 1 } }, 'NFR-02');
    expect(r).toMatchObject({ verdict: 'fail' });
    expect(r?.notes).toContain('DLQ messages: deliver 1');
  });

  it('NFR-02 AC4 any sent file missing fails', async () => {
    const missing = await lineage([...pair(1, 0, 1), ...pair(2, 0, 1, { stage: 'enveloped' })]);
    const r = verdict(
      { ...passing, runs: { burst: run(missing) }, load: { burst: intake(900, 2) } },
      'NFR-02',
    );
    expect(r).toMatchObject({ verdict: 'fail' });
    expect(r?.notes).toContain('1 of 2 inbound files not sent');
  });

  it('NFR-02 AC4 a file the generator got a 2xx for that tracking never shows is lost', () => {
    const r = verdict({ ...passing, runs: { burst: run(counts(899_999)) } }, 'NFR-02');
    expect(r).toMatchObject({
      verdict: 'fail',
      notes: '1 of 900000 accepted files not found in tracking',
    });
  });

  it('NFR-02 AC4 no DLQ counts, no burst window, a short run, a low rate or a failed request fail', () => {
    const { dlq: _dlq, ...noDlq } = passing;
    const { runs: _runs, ...noRuns } = passing;
    const failedRequest = intake(900, 900_000, 1);
    for (const input of [
      noDlq,
      noRuns,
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
  it('NFR-01 AC3 10 million documents a day over 24 hours passes; just under, a short run or a lost file fails', () => {
    const steady = (sent: number, found = sent) => ({
      ...base,
      runs: { steady: run(counts(found)) },
      load: { steady: intake(86_400, sent) },
    });
    expect(verdict(steady(10_000_000), 'NFR-01')?.verdict).toBe('pass');
    expect(verdict(steady(9_999_999), 'NFR-01')).toMatchObject({
      verdict: 'fail',
      notes: '9999999 a day',
    });
    expect(verdict(steady(10_000_000, 9_999_999), 'NFR-01')?.notes).toContain(
      'not found in tracking',
    );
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

  it('AC7 the report lists each run window, DLQ counts and latencies', async () => {
    const sent = await lineage(pair(1, 0, 3));
    const text = renderReport({ ...base, runs: { steady: run(sent) }, dlq: { deliver: 2 } });
    expect(text).toContain(`- steady window: ${WINDOW.from} to ${WINDOW.to}`);
    expect(text).toContain('## Receive to sent, steady run (NFR-03)');
    expect(text).toContain('| deliver | 2 |');
    expect(text).toContain('p50 3000 ms, p95 3000 ms, p99 3000 ms');
  });
});
