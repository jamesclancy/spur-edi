import { builder } from '../builder.ts';
import type { StatsPointShape } from '../sources/index.ts';
import { vocabEnum } from './common.ts';

const StatsBucketEnum = vocabEnum('StatsBucket', ['hour', 'day']);

interface Point {
  at: string;
  filesReceived: number;
  documents: number;
  filesSent: number;
  errors: number;
}

const StatsTotals = builder.objectRef<Point & { ackOverdue: number }>('StatsTotals').implement({
  fields: (t) => ({
    filesReceived: t.exposeInt('filesReceived'),
    documents: t.exposeInt('documents'),
    filesSent: t.exposeInt('filesSent'),
    errors: t.exposeInt('errors'),
    ackOverdue: t.exposeInt('ackOverdue'),
  }),
});

const StatsPoint = builder.objectRef<Point>('StatsPoint').implement({
  fields: (t) => ({
    at: t.expose('at', { type: 'DateTime' }),
    filesReceived: t.exposeInt('filesReceived'),
    documents: t.exposeInt('documents'),
    filesSent: t.exposeInt('filesSent'),
    errors: t.exposeInt('errors'),
  }),
});

const StatsCount = builder.objectRef<{ key: string; count: number }>('StatsCount').implement({
  fields: (t) => ({ key: t.exposeString('key'), count: t.exposeInt('count') }),
});

interface StatsShape {
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  totals: Point & { ackOverdue: number };
  series: Point[];
  errorsByCode: { key: string; count: number }[];
}

const Stats = builder.objectRef<StatsShape>('Stats').implement({
  fields: (t) => ({
    from: t.expose('from', { type: 'DateTime' }),
    to: t.expose('to', { type: 'DateTime' }),
    bucket: t.expose('bucket', { type: StatsBucketEnum }),
    totals: t.expose('totals', { type: StatsTotals }),
    series: t.expose('series', { type: [StatsPoint] }),
    errorsByCode: t.expose('errorsByCode', { type: [StatsCount] }),
  }),
});

const BUCKET_MS = { hour: 3_600_000, day: 86_400_000 } as const;
/** Empty buckets are filled in up to this many points; a wider range lists non-empty ones only. */
export const MAX_FILLED_POINTS = 1000;

/** The series with an empty point for every bucket of the range that has none. */
function filled(points: StatsPointShape[], from: string, to: string, bucket: 'hour' | 'day') {
  const step = BUCKET_MS[bucket];
  const byAt = new Map(points.map((p) => [Date.parse(p.at), p]));
  const end = Date.parse(to);
  const first = Math.floor(Date.parse(from) / step) * step;
  if ((end - first) / step <= MAX_FILLED_POINTS) {
    for (let at = first; at < end; at += step) {
      if (!byAt.has(at)) {
        byAt.set(at, {
          at: new Date(at).toISOString(),
          filesReceived: 0,
          documents: 0,
          filesSent: 0,
          errors: 0,
          ackOverdue: 0,
        });
      }
    }
  }
  return [...byAt.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
}

builder.queryFields((t) => ({
  stats: t.field({
    type: Stats,
    // CR-033: one point per UTC bucket up to MAX_FILLED_POINTS points (non-empty buckets only
    // past that); totals are the sums of the series.
    description: 'Counts from the search index (REQ-API-011).',
    args: {
      from: t.arg({ type: 'DateTime', required: true }),
      to: t.arg({ type: 'DateTime', required: true }),
      bucket: t.arg({ type: StatsBucketEnum, required: true }),
    },
    resolve: async (_, { from, to, bucket }, ctx) => {
      const read = await ctx.sources.stats.read({
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        bucket,
      });
      const points = filled(read.points, from, to, bucket);
      const series: Point[] = points.map(({ ackOverdue: _overdue, ...p }) => p);
      const sum = (k: keyof Omit<StatsPointShape, 'at'>) => points.reduce((n, p) => n + p[k], 0);
      return {
        from,
        to,
        bucket,
        totals: {
          at: from,
          filesReceived: sum('filesReceived'),
          documents: sum('documents'),
          filesSent: sum('filesSent'),
          errors: sum('errors'),
          ackOverdue: sum('ackOverdue'),
        },
        series,
        errorsByCode: read.errorsByCode,
      };
    },
  }),
}));
