import { z } from 'zod';

/** The parts of the k6 end-of-test summary (`handleSummary` data) the report reads. */
const summarySchema = z.object({
  state: z.object({ testRunDurationMs: z.number().nonnegative() }).partial().optional(),
  metrics: z.record(
    z.string(),
    z.object({
      values: z.record(z.string(), z.number()),
      thresholds: z.record(z.string(), z.object({ ok: z.boolean() })).optional(),
    }),
  ),
});

export interface K6Summary {
  durationSeconds: number;
  /** A metric's value (`count`, `rate`, `passes`, `p(95)`, ...), or undefined. */
  value(metric: string, stat: string): number | undefined;
  /** Thresholds that failed, as `metric: expression`. */
  failedThresholds: string[];
}

/** Validates a k6 summary at the boundary; the error names the source only. */
export function parseK6Summary(json: unknown, source: string): K6Summary {
  const parsed = summarySchema.safeParse(json);
  if (!parsed.success) throw new Error(`Not a k6 summary: ${source}`);
  const { metrics, state } = parsed.data;
  return {
    durationSeconds: (state?.testRunDurationMs ?? 0) / 1000,
    value: (metric, stat) => metrics[metric]?.values[stat],
    failedThresholds: Object.entries(metrics).flatMap(([name, m]) =>
      Object.entries(m.thresholds ?? {})
        .filter(([, t]) => !t.ok)
        .map(([expression]) => `${name}: ${expression}`),
    ),
  };
}
