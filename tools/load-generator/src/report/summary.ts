import { z } from 'zod';

const latency = z.object({
  count: z.number().int().nonnegative().optional(),
  p50: z.number(),
  p95: z.number(),
  p99: z.number(),
  max: z.number(),
});

/** What `spur-load --channel http --summary <file>` writes: one constant-rate intake run. */
const intakeSchema = z.object({
  kind: z.literal('intake'),
  targetRate: z.number(),
  filesSent: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  elapsedSeconds: z.number().nonnegative(),
  plannedSeconds: z.number().positive(),
  sendWindowSeconds: z.number().nonnegative(),
  latencyMs: latency,
});
export type IntakeSummary = z.infer<typeof intakeSchema>;

export const QUERY_KINDS = ['list', 'search', 'stats'] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];

/** What `spur-load queries --summary <file>` writes: the console query mix (NFR-04). */
const querySchema = z.object({
  kind: z.literal('queries'),
  targetRate: z.number(),
  requests: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  elapsedSeconds: z.number().nonnegative(),
  latencyMs: z.partialRecord(z.enum(QUERY_KINDS), latency),
});
export type QuerySummary = z.infer<typeof querySchema>;

/** Validates a summary at the boundary; the error names the source only. */
function parser<T>(schema: z.ZodType<T>, what: string) {
  return (json: unknown, source: string): T => {
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new Error(`Not ${what}: ${source}`);
    return parsed.data;
  };
}
export const parseIntakeSummary = parser(intakeSchema, 'an intake summary');
export const parseQuerySummary = parser(querySchema, 'a query summary');
