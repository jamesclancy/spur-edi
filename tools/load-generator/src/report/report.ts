import type { FileSizeResult } from '../file-size.ts';
import type { Lineage } from './latency.ts';
import { type IntakeSummary, QUERY_KINDS, type QuerySummary } from './summary.ts';

/** Section 16 targets. */
export const NFR_TARGETS = {
  docsPerDay: 10_000_000,
  steadySeconds: 86_400,
  peakRate: 1_000,
  peakSeconds: 900,
  latencyP95Ms: 30_000,
  latencyP99Ms: 120_000,
  queryP95Ms: 500,
  indexLagP99Seconds: 5,
  coldStartP95Ms: 1_500,
} as const;

export type Verdict = 'pass' | 'fail' | 'not measured';

export interface NfrResult {
  id: string;
  target: string;
  measured: string;
  verdict: Verdict;
  values?: Record<string, number>;
  notes?: string;
}

export interface ReportInput {
  target: 'local' | 'aws';
  /** The AWS environment; absent for the local stack. */
  env?: string;
  machine: string;
  generatedAt: string;
  /** Tracking read for each run's own window (SPEC-Q-841): steady judges p95, burst p99. */
  runs?: { steady?: RunEvidence; burst?: RunEvidence };
  /** Messages per dead-letter queue at the end of the run. */
  dlq?: Record<string, number>;
  /** Summaries of the load generator's runs (`spur-load --summary`, `spur-load queries`). */
  load?: { steady?: IntakeSummary; burst?: IntakeSummary; queries?: QuerySummary };
  indexLagP99Seconds?: number[];
  coldStartP95Ms?: number[];
  fileSize?: FileSizeResult[];
}

/** One run's window and the lineage of the inbound files created in it. */
export interface RunEvidence {
  window: { from: string; to: string };
  lineage: Lineage;
}

type RunName = 'steady' | 'burst';

const verdictOf = (problems: string[]): Pick<NfrResult, 'verdict' | 'notes'> =>
  problems.length === 0 ? { verdict: 'pass' } : { verdict: 'fail', notes: problems.join('; ') };
const notMeasured = (id: string, target: string): NfrResult => ({
  id,
  target,
  measured: '-',
  verdict: 'not measured',
});
const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Accepted files, rate and failed requests of an intake run. The rate is over the send window:
 * the planned window, or longer when the sends fell behind it. The last send's own latency is not
 * part of it, so a run that kept to its plan has exactly its target rate.
 */
function intake(run: IntakeSummary) {
  const seconds = Math.max(run.plannedSeconds, run.sendWindowSeconds);
  return {
    accepted: run.filesSent,
    seconds,
    rate: seconds > 0 ? run.filesSent / seconds : 0,
    failed: run.errors,
  };
}

/** Accepted files that tracking does not have, and inbound files never sent (NFR-02 no loss). */
function lossProblems(input: ReportInput, name: RunName, summary: IntakeSummary): string[] {
  const evidence = input.runs?.[name];
  if (evidence === undefined) return [`no ${name} run window read, so loss was not checked`];
  const { lineage } = evidence;
  const problems: string[] = [];
  const notFound = summary.filesSent - lineage.inboundFiles;
  if (notFound > 0) {
    problems.push(`${notFound} of ${summary.filesSent} accepted files not found in tracking`);
  }
  if (lineage.missing > 0) {
    problems.push(`${lineage.missing} of ${lineage.inboundFiles} inbound files not sent`);
  }
  return problems;
}

function nfr01(input: ReportInput): NfrResult {
  const target = '10 million documents a day for 24 hours';
  const summary = input.load?.steady;
  if (summary === undefined) return notMeasured('NFR-01', target);
  const run = intake(summary);
  const perDay = run.rate * 86_400;
  const problems = [
    ...(run.seconds < NFR_TARGETS.steadySeconds ? [`ran ${round(run.seconds)} s, not 24 h`] : []),
    ...(perDay < NFR_TARGETS.docsPerDay ? [`${Math.round(perDay)} a day`] : []),
    ...(run.failed > 0 ? [`${run.failed} requests failed`] : []),
    ...lossProblems(input, 'steady', summary),
  ];
  return {
    id: 'NFR-01',
    target,
    measured: `${Math.round(perDay)} a day over ${round(run.seconds)} s`,
    values: { perDay, seconds: run.seconds },
    ...verdictOf(problems),
  };
}

function nfr02(input: ReportInput): NfrResult {
  const target = '1,000 a second for 15 minutes, no loss, no DLQ messages';
  const summary = input.load?.burst;
  if (summary === undefined) return notMeasured('NFR-02', target);
  const run = intake(summary);
  const dead = Object.entries(input.dlq ?? {}).filter(([, n]) => n > 0);
  const problems = [
    ...(run.seconds < NFR_TARGETS.peakSeconds ? [`ran ${round(run.seconds)} s, not 15 min`] : []),
    ...(run.rate < NFR_TARGETS.peakRate ? [`${round(run.rate)} a second`] : []),
    ...(run.failed > 0 ? [`${run.failed} requests failed`] : []),
    ...lossProblems(input, 'burst', summary),
    ...(input.dlq === undefined ? ['no DLQ counts supplied'] : []),
    ...(dead.length > 0 ? [`DLQ messages: ${dead.map(([q, n]) => `${q} ${n}`).join(', ')}`] : []),
  ];
  return {
    id: 'NFR-02',
    target,
    measured: `${round(run.rate)} a second over ${round(run.seconds)} s, ${run.accepted} accepted`,
    values: { rate: run.rate, seconds: run.seconds },
    ...verdictOf(problems),
  };
}

// SPEC-Q-840: section 16 gives p95 "at design rate" and p99 "at peak", so p95 is judged on the
// steady run and p99 on the burst run, each over its own window.
function nfr03(input: ReportInput): NfrResult {
  const target = 'p95 under 30 s at design rate (steady), p99 under 120 s at peak (burst)';
  const { steady, burst } = input.runs ?? {};
  if (steady === undefined && burst === undefined) return notMeasured('NFR-03', target);
  const problems: string[] = [];
  const measured: string[] = [];
  const values: Record<string, number> = {};
  const judge = (name: RunName, p: 'p95' | 'p99', limit: number) => {
    const evidence = input.runs?.[name];
    if (evidence === undefined) {
      problems.push(`no ${name} run, so ${p} was not judged`);
      return;
    }
    const s = evidence.lineage.latency;
    values[`${name}Count`] = s.count;
    values[`${name}${p.toUpperCase()}`] = s[p];
    if (s.count === 0) {
      problems.push(`no sent file of the ${name} run to time`);
      return;
    }
    measured.push(`${name} ${p} ${s[p]} ms over ${s.count} files`);
    if (s[p] >= limit) problems.push(`${name} ${p} ${s[p]} ms`);
  };
  judge('steady', 'p95', NFR_TARGETS.latencyP95Ms);
  judge('burst', 'p99', NFR_TARGETS.latencyP99Ms);
  return {
    id: 'NFR-03',
    target,
    measured: measured.join(', ') || '-',
    values,
    ...verdictOf(problems),
  };
}

function nfr04(input: ReportInput): NfrResult {
  const target = 'p95 under 500 ms for filtered lists and searches';
  const summary = input.load?.queries;
  if (summary === undefined) return notMeasured('NFR-04', target);
  const values: Record<string, number> = {};
  const problems: string[] = [];
  for (const tag of QUERY_KINDS) {
    const v = summary.latencyMs[tag]?.p95;
    if (v !== undefined) values[tag] = v;
    if (tag === 'stats') continue;
    if (v === undefined) problems.push(`no ${tag} queries`);
    else if (v >= NFR_TARGETS.queryP95Ms) problems.push(`${tag} p95 ${round(v)} ms`);
  }
  if (summary.errors > 0) problems.push(`${summary.errors} of ${summary.requests} queries failed`);
  const measured = Object.entries(values)
    .map(([tag, v]) => `${tag} p95 ${round(v)} ms`)
    .join(', ');
  return { id: 'NFR-04', target, measured: measured || '-', values, ...verdictOf(problems) };
}

/** Every period of a metric export under the limit (NFR-05, NFR-11). */
function periods(
  id: string,
  target: string,
  values: number[] | undefined,
  limit: number,
  unit: string,
): NfrResult {
  if (values === undefined) return notMeasured(id, target);
  const max = values.length === 0 ? 0 : Math.max(...values);
  const problems =
    values.length === 0 ? ['the export has no values'] : max >= limit ? [`${max} ${unit}`] : [];
  return {
    id,
    target,
    measured: `worst period ${max} ${unit} of ${values.length}`,
    values: { max, periods: values.length },
    ...verdictOf(problems),
  };
}

function nfr06(input: ReportInput): NfrResult {
  const target = 'file at the cap processed, cap plus one byte FILE_TOO_LARGE';
  const results = input.fileSize;
  if (results === undefined) return notMeasured('NFR-06', target);
  const problems = results.flatMap((r) => {
    const ok =
      r.size === 'cap' ? r.outcome === 'sent' : ['FILE_TOO_LARGE', 'refused'].includes(r.outcome);
    return ok ? [] : [`${r.channel} ${r.size}: ${r.outcome}`];
  });
  if (results.length === 0) problems.push('no file sent');
  const measured = results.map((r) => `${r.channel} ${r.size} ${r.outcome}`).join(', ');
  return { id: 'NFR-06', target, measured: measured || '-', ...verdictOf(problems) };
}

/** Pass or fail per NFR against section 16; an NFR without input is not measured. */
export function evaluate(input: ReportInput): NfrResult[] {
  return [
    nfr01(input),
    nfr02(input),
    nfr03(input),
    nfr04(input),
    periods(
      'NFR-05',
      'IndexLagSeconds p99 under 5 s',
      input.indexLagP99Seconds,
      NFR_TARGETS.indexLagP99Seconds,
      's',
    ),
    nfr06(input),
    periods(
      'NFR-11',
      'API Lambda Init Duration p95 under 1.5 s',
      input.coldStartP95Ms,
      NFR_TARGETS.coldStartP95Ms,
      'ms',
    ),
  ];
}

/** Only staging runs are G6 evidence (Q-690). */
export const isG6Evidence = (input: ReportInput): boolean =>
  input.target === 'aws' && input.env === 'staging';

/** `load-<env>-<date>.md`; the local stack is `local`. */
export function reportFileName(input: ReportInput): string {
  const env = input.target === 'local' ? 'local' : (input.env ?? 'aws');
  return `load-${env}-${input.generatedAt.slice(0, 10)}.md`;
}

export function renderReport(input: ReportInput, results = evaluate(input)): string {
  const target = input.target === 'local' ? 'local' : `aws (${input.env ?? '?'})`;
  const lines = [
    `# Load test report: ${target}, ${input.generatedAt.slice(0, 10)}`,
    '',
    `- Target: ${target}`,
    `- Machine: ${input.machine}`,
    ...(['steady', 'burst'] as const).flatMap((name) => {
      const w = input.runs?.[name]?.window;
      return w === undefined ? [] : [`- ${name} window: ${w.from} to ${w.to}`];
    }),
    `- Generated: ${input.generatedAt}`,
    `- G6 evidence: ${
      isG6Evidence(input) ? 'yes' : 'no (not G6 evidence: only staging runs count, Q-690)'
    }`,
    '',
    '| NFR | Target | Measured | Result |',
    '| --- | --- | --- | --- |',
    ...results.map((r) => `| ${r.id} | ${r.target} | ${r.measured} | ${r.verdict} |`),
  ];
  for (const name of ['steady', 'burst'] as const) {
    const lineage = input.runs?.[name]?.lineage;
    if (lineage === undefined) continue;
    const s = lineage.latency;
    lines.push(
      '',
      `## Receive to sent, ${name} run (NFR-03)`,
      '',
      `Inbound files ${lineage.inboundFiles}, sent ${lineage.sentFiles}, missing ${lineage.missing}, ` +
        `merged outbound files left out ${lineage.merged}, timed without a SENT event ` +
        `${lineage.sentEventMissing}.`,
      `p50 ${s.p50} ms, p95 ${s.p95} ms, p99 ${s.p99} ms, max ${s.max} ms over ${s.count} files.`,
      ...(lineage.missingIds.length === 0
        ? []
        : [
            '',
            `Missing inbound files (first ${lineage.missingIds.length}): ${lineage.missingIds.join(', ')}`,
          ]),
    );
  }
  if (input.dlq !== undefined) {
    lines.push('', '## DLQ counts', '', '| Queue | Messages |', '| --- | --- |');
    for (const [queue, n] of Object.entries(input.dlq)) lines.push(`| ${queue} | ${n} |`);
  }
  const notes = results.filter((r) => r.notes !== undefined);
  if (notes.length > 0) {
    lines.push('', '## Why each failure failed', '');
    for (const r of notes) lines.push(`- ${r.id}: ${r.notes}`);
  }
  return `${lines.join('\n')}\n`;
}
