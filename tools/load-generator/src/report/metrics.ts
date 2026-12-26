import { z } from 'zod';

// SPEC-Q-842: the export is `aws cloudwatch get-metric-data` JSON; the worst period decides.
/** `aws cloudwatch get-metric-data` output: one result per query (SPEC-Q-842). */
const exportSchema = z.object({
  MetricDataResults: z
    .array(z.object({ Id: z.string().optional(), Values: z.array(z.number()) }))
    .min(1),
});

/**
 * The values of a CloudWatch metric export, every result together: one value per period of the
 * statistic the query asked for (p99 `IndexLagSeconds` for NFR-05, p95 `InitDuration` for NFR-11).
 */
export function parseMetricExport(json: unknown, source: string): number[] {
  const parsed = exportSchema.safeParse(json);
  if (!parsed.success) throw new Error(`Not a CloudWatch get-metric-data export: ${source}`);
  return parsed.data.MetricDataResults.flatMap((r) => r.Values);
}
