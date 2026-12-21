import { SpurError } from '@spur/domain';
import type { ArtifactIndexDoc, Page, StatsBucket, StatsResult } from '@spur/ports';
import { z } from 'zod';
import { encodeCursor } from './cursor.ts';

// OpenSearch responses are external input: validated here before they reach a caller.

const searchResponseSchema = z.object({
  hits: z.object({
    total: z.object({ value: z.number().int() }).optional(),
    hits: z.array(
      z.object({
        _source: z.record(z.string(), z.unknown()),
        sort: z.tuple([z.number(), z.string()]),
      }),
    ),
  }),
});

const termsSchema = z.object({
  buckets: z.array(z.object({ key: z.string(), doc_count: z.number().int() })),
});

const statsResponseSchema = z.object({
  aggregations: z.object({
    buckets: z.object({
      buckets: z.array(
        z.object({
          key: z.number(),
          doc_count: z.number().int(),
          byStatus: termsSchema,
          byDirection: termsSchema,
        }),
      ),
    }),
    errorsByCode: termsSchema,
  }),
});

function unexpected(what: string, error: z.ZodError): SpurError {
  return new SpurError('INTERNAL', `Unexpected OpenSearch ${what} response`, {
    details: { problems: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
  });
}

function counts(terms: z.infer<typeof termsSchema>): Record<string, number> {
  return Object.fromEntries(terms.buckets.map((b) => [b.key, b.doc_count]));
}

/** Turns a `buildQuery` response into a page of `first` items. */
export function parseSearchResponse(body: unknown, first: number): Page<ArtifactIndexDoc> {
  const parsed = searchResponseSchema.safeParse(body);
  if (!parsed.success) throw unexpected('search', parsed.error);
  const hits = parsed.data.hits.hits;
  const pageHits = hits.slice(0, first);
  const last = pageHits.at(-1);
  const page: Page<ArtifactIndexDoc> = {
    items: pageHits.map((h) => h._source as unknown as ArtifactIndexDoc),
    hasNextPage: hits.length > first,
  };
  if (last !== undefined) page.endCursor = encodeCursor(last.sort);
  if (parsed.data.hits.total !== undefined) page.totalCount = parsed.data.hits.total.value;
  return page;
}

/** Turns a `buildStats` response into a `StatsResult`. */
export function parseStatsResponse(body: unknown): StatsResult {
  const parsed = statsResponseSchema.safeParse(body);
  if (!parsed.success) throw unexpected('aggregation', parsed.error);
  const aggs = parsed.data.aggregations;
  const buckets: StatsBucket[] = aggs.buckets.buckets
    .filter((b) => b.doc_count > 0)
    .map((b) => ({
      start: new Date(b.key).toISOString(),
      byStatus: counts(b.byStatus),
      byDirection: counts(b.byDirection),
      total: b.doc_count,
    }));
  return { buckets, errorsByCode: counts(aggs.errorsByCode) };
}
