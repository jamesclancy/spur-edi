import { SpurError } from '@spur/domain';
import type {
  ArtifactIndexDoc,
  KindDirection,
  Page,
  PartnerCount,
  StatsBucket,
  StatsResult,
} from '@spur/ports';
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

const countSchema = z.object({ doc_count: z.number().int() });

const partnerTermsSchema = z.object({
  partners: z.object({
    buckets: z.array(
      z.object({ key: z.string(), doc_count: z.number().int(), errors: countSchema }),
    ),
  }),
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
          byKind: z.object({
            kinds: z.object({
              buckets: z.array(z.object({ key: z.string(), directions: termsSchema })),
            }),
          }),
          filesSent: countSchema,
          ackOverdue: countSchema,
        }),
      ),
    }),
    errorsByCode: termsSchema,
    partnersIn: partnerTermsSchema.optional(),
    partnersOut: partnerTermsSchema.optional(),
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

function kindDirections(
  kinds: { key: string; directions: z.infer<typeof termsSchema> }[],
): Partial<Record<KindDirection, number>> {
  const out: Partial<Record<KindDirection, number>> = {};
  for (const k of kinds) {
    for (const d of k.directions.buckets) out[`${k.key}:${d.key}` as KindDirection] = d.doc_count;
  }
  return out;
}

/** In + out descending, then partner id ascending; the first `top` (CR-033). */
export function topPartnerCounts(counts: Iterable<PartnerCount>, top: number): PartnerCount[] {
  return [...counts]
    .sort(
      (a, b) =>
        b.in + b.out - (a.in + a.out) ||
        (a.partnerId < b.partnerId ? -1 : a.partnerId > b.partnerId ? 1 : 0),
    )
    .slice(0, top);
}

function partnerCounts(
  aggs: z.infer<typeof statsResponseSchema>['aggregations'],
  top: number,
): PartnerCount[] {
  const byId = new Map<string, PartnerCount>();
  const add = (side: 'in' | 'out', terms: z.infer<typeof partnerTermsSchema> | undefined) => {
    for (const b of terms?.partners.buckets ?? []) {
      const c = byId.get(b.key) ?? { partnerId: b.key, in: 0, out: 0, errors: 0 };
      c[side] += b.doc_count;
      c.errors += b.errors.doc_count;
      byId.set(b.key, c);
    }
  };
  add('in', aggs.partnersIn);
  add('out', aggs.partnersOut);
  return topPartnerCounts(byId.values(), top);
}

/** Turns a `buildStats` response into a `StatsResult`; `topPartners` as in the spec. */
export function parseStatsResponse(body: unknown, topPartners?: number): StatsResult {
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
      byKindDirection: kindDirections(b.byKind.kinds.buckets),
      filesSent: b.filesSent.doc_count,
      ackOverdue: b.ackOverdue.doc_count,
    }));
  const result: StatsResult = { buckets, errorsByCode: counts(aggs.errorsByCode) };
  if (topPartners !== undefined) result.byPartner = partnerCounts(aggs, topPartners);
  return result;
}
