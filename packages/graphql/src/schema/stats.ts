import { builder } from '../builder.ts';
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
/** At most this many points, so a wide range cannot make the stub allocate without bound. */
const MAX_POINTS = 400;

builder.queryFields((t) => ({
  stats: t.field({
    type: Stats,
    description: 'Counts from the search index (REQ-API-011).',
    args: {
      from: t.arg({ type: 'DateTime', required: true }),
      to: t.arg({ type: 'DateTime', required: true }),
      bucket: t.arg({ type: StatsBucketEnum, required: true }),
    },
    resolve: (_, { from, to, bucket }, ctx) => {
      const inRange = ctx.data.artifacts.filter((a) => a.createdAt >= from && a.createdAt <= to);
      const start = Date.parse(from);
      const step = BUCKET_MS[bucket];
      const series: Point[] = [];
      for (let at = start; at <= Date.parse(to) && series.length < MAX_POINTS; at += step) {
        const rows = inRange.filter((a) => {
          const time = Date.parse(a.createdAt);
          return time >= at && time < at + step;
        });
        series.push({
          at: new Date(at).toISOString(),
          filesReceived: rows.filter((a) => a.kind === 'file' && a.direction === 'in').length,
          documents: rows.filter((a) => a.kind === 'document').length,
          filesSent: rows.filter((a) => a.kind === 'file' && a.stage === 'sent').length,
          errors: rows.filter((a) => a.status === 'error').length,
        });
      }
      const sum = (k: keyof Omit<Point, 'at'>) => series.reduce((n, p) => n + p[k], 0);
      const codes = new Map<string, number>();
      for (const a of inRange) {
        if (a.error) codes.set(a.error.code, (codes.get(a.error.code) ?? 0) + 1);
      }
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
          ackOverdue: inRange.filter((a) => a.ackState === 'overdue').length,
        },
        series,
        errorsByCode: [...codes].map(([key, count]) => ({ key, count })),
      };
    },
  }),
}));
