import type { ArtifactFilter, PageRequest, StatsSpec } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { encodeCursor } from '../src/cursor.ts';
import type { SearchRequest } from '../src/query-builder.ts';
import * as builders from '../src/query-builder.ts';

const TENANT = '0190a000-0000-7000-8000-00000000000a';
const WINDOW = { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' };

/** One sample value for every optional `ArtifactFilter` field of section 13. */
type OptionalField = Exclude<keyof ArtifactFilter, 'from' | 'to'>;
const FIELD_SAMPLES: Required<Pick<ArtifactFilter, OptionalField>> = {
  kind: 'file',
  direction: 'out',
  stage: ['parsed', 'sent'],
  status: ['error'],
  partnerId: 'partner-1',
  routeId: 'route-1',
  channelId: 'channel-1',
  messageType: 'ORDERS',
  businessRef: 'PO-1*',
  controlRef: 'ICN0001',
  filename: 'orders.edi',
  test: true,
  ackState: ['overdue'],
  includeChunks: true,
  partnerIds: ['partner-1', 'partner-2'],
};
const FIELDS = Object.keys(FIELD_SAMPLES) as (keyof typeof FIELD_SAMPLES)[];

/** Every filter built from zero, one or two optional fields (plus the required window). */
function filterCombinations(): ArtifactFilter[] {
  const out: ArtifactFilter[] = [{ ...WINDOW }];
  for (const [i, a] of FIELDS.entries()) {
    out.push({ ...WINDOW, [a]: FIELD_SAMPLES[a] });
    for (const b of FIELDS.slice(i + 1)) {
      out.push({ ...WINDOW, [a]: FIELD_SAMPLES[a], [b]: FIELD_SAMPLES[b] });
    }
  }
  return out;
}

const PAGES: PageRequest[] = [
  {},
  { first: 10 },
  { first: 3, after: encodeCursor([1_700_000_000_000, 'x']) },
];
const SPECS: StatsSpec[] = [
  { ...WINDOW, bucket: 'hour' },
  { ...WINDOW, bucket: 'day' },
  { ...WINDOW, bucket: 'day', topPartners: 10 },
  { ...WINDOW, bucket: 'day', topPartners: 10, partnerIds: ['partner-1'] },
];

/**
 * Every exported builder with the inputs that cover its query paths. A new export without an
 * entry here fails the walk below, so no query path can skip the tenant check.
 */
const PATHS: Record<string, (tenantId: string) => SearchRequest[]> = {
  buildQuery: (t) =>
    filterCombinations().flatMap((f) => PAGES.map((p) => builders.buildQuery(t, f, p))),
  buildStats: (t) => SPECS.map((s) => builders.buildStats(t, s)),
};

function expectTenantScoped(request: SearchRequest, tenantId: string): void {
  expect(request.routing).toBe(tenantId);
  expect(request.index).toBe('artifacts-*');
  // The only top-level query is a bool filter, so no clause can widen past the tenant term.
  expect(Object.keys(request.body.query)).toEqual(['bool']);
  expect(Object.keys(request.body.query.bool)).toEqual(['filter']);
  expect(request.body.query.bool.filter).toContainEqual({ term: { tenantId } });
}

describe('REQ-SRCH-002 query builder tenant filter', () => {
  it('REQ-SRCH-002 every exported builder function has a query path entry', () => {
    const exported = Object.entries(builders)
      .filter(([, v]) => typeof v === 'function')
      .map(([k]) => k)
      .sort();
    expect(exported).toEqual(Object.keys(PATHS).sort());
  });

  it('REQ-SRCH-002 REQ-SEC-001 every query path has tenant filter and tenant routing', () => {
    let walked = 0;
    for (const [name, build] of Object.entries(PATHS)) {
      for (const tenantId of [TENANT, '0190a000-0000-7000-8000-00000000000b']) {
        for (const request of build(tenantId)) {
          walked += 1;
          try {
            expectTenantScoped(request, tenantId);
          } catch (error) {
            throw new Error(`${name} lacks the tenant scope: ${JSON.stringify(request)}`, {
              cause: error,
            });
          }
        }
      }
    }
    // 1 + 15 + 105 filters x 3 pages, plus 4 stats specs, for two tenants.
    expect(walked).toBe(2 * (121 * 3 + 4));
  });

  it('REQ-SRCH-002 the filter combinations cover every ArtifactFilter field', () => {
    const seen = new Set(filterCombinations().flatMap((f) => Object.keys(f)));
    expect([...seen].sort()).toEqual([...FIELDS, 'from', 'to'].sort());
  });

  it('REQ-SRCH-002 builders reject a missing tenant id', () => {
    expect(() => builders.buildQuery('', WINDOW)).toThrow(
      expect.objectContaining({ code: 'FIELD_INVALID' }),
    );
    expect(() => builders.buildStats('', { ...WINDOW, bucket: 'day' })).toThrow(/tenant id/);
  });
});

describe('section 13 ArtifactFilter translation', () => {
  const clauses = (f: Partial<ArtifactFilter>) =>
    builders.buildQuery(TENANT, { ...WINDOW, ...f }).body.query.bool.filter;

  const notChunk = {
    bool: {
      must_not: [
        {
          bool: {
            filter: [
              { term: { kind: 'file' } },
              { term: { direction: 'in' } },
              { exists: { field: 'parentIds' } },
            ],
          },
        },
      ],
    },
  };

  it('REQ-API-011 the window becomes a createdAt range, inclusive from and exclusive to', () => {
    expect(clauses({})).toEqual([
      { term: { tenantId: TENANT } },
      notChunk,
      { range: { createdAt: { gte: '2026-11-01T00:00:00.000Z', lt: '2026-12-01T00:00:00.000Z' } } },
    ]);
  });

  it('CR-033 chunk files are left out unless includeChunks is true', () => {
    expect(clauses({ includeChunks: false })).toContainEqual(notChunk);
    expect(clauses({ includeChunks: true })).not.toContainEqual(notChunk);
    expect(clauses({ includeChunks: true })).toHaveLength(2);
  });

  it('CR-033 stats add kind by direction, sent files, overdue acks and partner terms', () => {
    const plain = builders.buildStats(TENANT, { ...WINDOW, bucket: 'day' }).body;
    const sub = (plain.aggs as { buckets: { aggs: Record<string, unknown> } }).buckets.aggs;
    expect(Object.keys(sub)).toEqual([
      'byStatus',
      'byDirection',
      'byKind',
      'filesSent',
      'ackOverdue',
    ]);
    expect(sub.byKind).toMatchObject({ filter: notChunk });
    expect(plain.aggs).not.toHaveProperty('partnersIn');
    const top = builders.buildStats(TENANT, { ...WINDOW, bucket: 'day', topPartners: 5 }).body;
    expect(top.aggs).toHaveProperty('partnersIn.aggs.partners.terms.field', 'fromPartnerId');
    expect(top.aggs).toHaveProperty('partnersOut.aggs.partners.terms.field', 'toPartnerId');
  });

  it.each([
    [{ kind: 'file' }, { term: { kind: 'file' } }],
    [{ direction: 'in' }, { term: { direction: 'in' } }],
    [{ stage: ['parsed'] }, { terms: { stage: ['parsed'] } }],
    [{ status: ['ok', 'error'] }, { terms: { status: ['ok', 'error'] } }],
    [
      { partnerId: 'p1' },
      {
        bool: {
          should: [{ term: { fromPartnerId: 'p1' } }, { term: { toPartnerId: 'p1' } }],
          minimum_should_match: 1,
        },
      },
    ],
    [{ routeId: 'r1' }, { term: { routeId: 'r1' } }],
    [{ channelId: 'c1' }, { term: { channelId: 'c1' } }],
    [{ messageType: 'ORDERS' }, { term: { messageType: 'ORDERS' } }],
    [{ businessRef: 'PO-1' }, { term: { businessRef: 'po-1' } }],
    [{ businessRef: 'PO-1*' }, { prefix: { businessRef: { value: 'po-1' } } }],
    [{ controlRef: 'ICN1' }, { term: { controlRef: 'icn1' } }],
    [{ controlRef: 'ICN*' }, { prefix: { controlRef: { value: 'icn' } } }],
    [
      { filename: 'ACME_Orders.edi' },
      { match: { filename: { query: 'acme orders edi', operator: 'and' } } },
    ],
    [{ test: false }, { term: { test: false } }],
    [{ ackState: ['expected'] }, { terms: { ackState: ['expected'] } }],
  ] as [Partial<ArtifactFilter>, unknown][])(
    'REQ-API-011 %j becomes one clause',
    (filter, clause) => {
      const all = clauses(filter);
      expect(all).toHaveLength(4);
      expect(all[1]).toEqual(clause);
    },
  );

  it('REQ-SEC-015 WP-806 AC1 partnerIds is a from-or-to terms clause beside the tenant filter', () => {
    const scope = {
      bool: {
        should: [
          { terms: { fromPartnerId: ['p1', 'p2'] } },
          { terms: { toPartnerId: ['p1', 'p2'] } },
        ],
        minimum_should_match: 1,
      },
    };
    const all = clauses({ partnerIds: ['p1', 'p2'] });
    expect(all).toHaveLength(4);
    expect(all[0]).toEqual({ term: { tenantId: TENANT } });
    expect(all[1]).toEqual(scope);
    // An empty scope still adds the clause, which matches nothing; it never widens to all.
    expect(clauses({ partnerIds: [] })[1]).toEqual({
      bool: {
        should: [{ terms: { fromPartnerId: [] } }, { terms: { toPartnerId: [] } }],
        minimum_should_match: 1,
      },
    });
    const stats = builders.buildStats(TENANT, {
      ...WINDOW,
      bucket: 'day',
      topPartners: 5,
      partnerIds: ['p1', 'p2'],
    }).body;
    expect(stats.query.bool.filter[1]).toEqual(scope);
    // A scoped breakdown names only partners in the scope.
    expect(stats.aggs).toHaveProperty('partnersIn.aggs.partners.terms.include', ['p1', 'p2']);
    expect(stats.aggs).toHaveProperty('partnersOut.aggs.partners.terms.include', ['p1', 'p2']);
  });

  it('REQ-API-011 empty arrays add no clause', () => {
    expect(clauses({ stage: [], status: [], ackState: [] })).toHaveLength(3);
  });

  it('section 7 sorts newest first with an id tie-breaker and pages with search_after', () => {
    const first = builders.buildQuery(TENANT, WINDOW, {});
    expect(first.body.size).toBe(51);
    expect(first.body.track_total_hits).toBe(true);
    expect(first.body.sort).toEqual([{ createdAt: { order: 'desc' } }, { id: { order: 'desc' } }]);
    expect(first.body).not.toHaveProperty('search_after');
    const next = builders.buildQuery(TENANT, WINDOW, {
      first: 5,
      after: encodeCursor([42, 'id-9']),
    });
    expect(next.body.size).toBe(6);
    expect(next.body.search_after).toEqual([42, 'id-9']);
  });

  it('REQ-API-011 invalid input is rejected with FIELD_INVALID', () => {
    const bad = [
      { ...WINDOW, from: WINDOW.to },
      { ...WINDOW, from: 'yesterday' },
      { ...WINDOW, businessRef: '*' },
      { ...WINDOW, filename: '..' },
      { ...WINDOW, kind: 'folder' },
      { ...WINDOW, unknown: 1 },
    ] as unknown as ArtifactFilter[];
    for (const f of bad) {
      expect(() => builders.buildQuery(TENANT, f), JSON.stringify(f)).toThrow(
        expect.objectContaining({ name: 'SpurError', code: 'FIELD_INVALID' }),
      );
    }
    expect(() => builders.buildQuery(TENANT, WINDOW, { first: 501 })).toThrow(/page request/);
    expect(() => builders.buildQuery(TENANT, WINDOW, { after: 'bm9wZQ' })).toThrow(/cursor/);
    expect(() => builders.buildStats(TENANT, { ...WINDOW, bucket: 'week' as 'day' })).toThrow(
      /stats spec/,
    );
  });
});

describe('section 7 dashboard aggregations', () => {
  it.each([
    ['hour', '1h'],
    ['day', '1d'],
  ] as const)(
    'section 7 %s buckets are a UTC date histogram with status, direction and error counts',
    (bucket, interval) => {
      const { body } = builders.buildStats(TENANT, { ...WINDOW, bucket });
      expect(body.size).toBe(0);
      expect(body.query.bool.filter).toEqual([
        { term: { tenantId: TENANT } },
        {
          range: { createdAt: { gte: '2026-11-01T00:00:00.000Z', lt: '2026-12-01T00:00:00.000Z' } },
        },
      ]);
      expect(body.aggs).toMatchObject({
        buckets: {
          date_histogram: {
            field: 'createdAt',
            calendar_interval: interval,
            time_zone: 'UTC',
            min_doc_count: 1,
          },
          aggs: {
            byStatus: { terms: { field: 'status' } },
            byDirection: { terms: { field: 'direction' } },
          },
        },
        errorsByCode: { terms: { field: 'error.code' } },
      });
    },
  );
});
