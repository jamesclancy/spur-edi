import { describe, expect, it } from 'vitest';
import { buildBulkUpsert } from '../src/bulk.ts';
import { compareSortKeys, decodeCursor, encodeCursor, sortKeyOf } from '../src/cursor.ts';
import { filenameTokens, normalizeFilter, parseRef, refMatches } from '../src/filter.ts';
import { parseSearchResponse, parseStatsResponse } from '../src/response.ts';
import { toIndexDoc } from '../src/to-doc.ts';
import { fullArtifact } from './fixtures.ts';

describe('section 7 cursors', () => {
  it('section 7 cursors round-trip and are opaque', () => {
    const cursor = encodeCursor([1_763_200_800_000, 'abc']);
    expect(cursor).not.toContain('abc');
    expect(decodeCursor(cursor)).toEqual([1_763_200_800_000, 'abc']);
  });

  it.each([
    '',
    '!!',
    Buffer.from('[1]').toString('base64url'),
    Buffer.from('{"a":1}').toString('base64url'),
  ])('section 7 rejects malformed cursor %j', (cursor) => {
    expect(() => decodeCursor(cursor)).toThrow(expect.objectContaining({ code: 'FIELD_INVALID' }));
  });

  it('section 7 orders newest first, then by id descending', () => {
    const a = sortKeyOf({ createdAt: '2026-11-15T10:00:00.000Z', id: 'b' });
    const b = sortKeyOf({ createdAt: '2026-11-15T10:00:00.000Z', id: 'a' });
    const c = sortKeyOf({ createdAt: '2026-11-14T10:00:00.000Z', id: 'z' });
    expect([c, b, a].sort(compareSortKeys)).toEqual([a, b, c]);
    expect(compareSortKeys(a, a)).toBe(0);
  });
});

describe('section 7 filter normalization', () => {
  it('SPEC-Q-026 refs are exact unless they end with *', () => {
    expect(parseRef('PO-1')).toEqual({ value: 'po-1', prefix: false });
    expect(parseRef('PO-1*')).toEqual({ value: 'po-1', prefix: true });
    expect(refMatches(parseRef('po-1'), 'PO-1')).toBe(true);
    expect(refMatches(parseRef('po-1'), 'PO-10')).toBe(false);
    expect(refMatches(parseRef('po-1*'), 'PO-10')).toBe(true);
    expect(refMatches(parseRef('po-1*'), undefined)).toBe(false);
  });

  it('section 7 filename tokens are lower-case runs of letters and digits', () => {
    expect(filenameTokens('ACME_Orders-2026.11.edi')).toEqual([
      'acme',
      'orders',
      '2026',
      '11',
      'edi',
    ]);
    expect(filenameTokens('Müller Bestellung')).toEqual(['müller', 'bestellung']);
  });

  it('section 7 instants are normalized to UTC', () => {
    const f = normalizeFilter({ from: '2026-11-01T01:00:00+01:00', to: '2026-11-02T00:00:00Z' });
    expect(f).toEqual({
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-11-02T00:00:00.000Z',
      includeChunks: false,
    });
  });
});

describe('section 7 bulk upsert body', () => {
  it('REQ-SRCH-002 routes by tenant, versions externally and targets the monthly index', () => {
    const a = toIndexDoc(fullArtifact());
    const b = toIndexDoc(
      fullArtifact({
        id: 'other',
        tenantId: 'tenant-b',
        createdAt: '2026-10-31T23:00:00Z',
        version: 2,
      }),
    );
    const body = buildBulkUpsert([a, b]);
    expect(body).toEqual([
      {
        index: {
          _index: 'artifacts-2026.11',
          _id: a.id,
          routing: a.tenantId,
          version: 7,
          version_type: 'external',
        },
      },
      a,
      {
        index: {
          _index: 'artifacts-2026.10',
          _id: 'other',
          routing: 'tenant-b',
          version: 2,
          version_type: 'external',
        },
      },
      b,
    ]);
  });

  it('section 7 bulk bodies never carry payload references', () => {
    const body = buildBulkUpsert([fullArtifact() as never]);
    expect(body[1]).not.toHaveProperty('blob');
    expect(body[1]).not.toHaveProperty('tree');
  });

  it('section 7 rejects a document without placement fields', () => {
    const doc = { ...toIndexDoc(fullArtifact()), tenantId: '' };
    expect(() => buildBulkUpsert([doc])).toThrow(
      expect.objectContaining({ code: 'FIELD_INVALID' }),
    );
  });
});

describe('section 7 OpenSearch responses', () => {
  const hit = (id: string, ms: number) => ({ _source: { id }, sort: [ms, id] });

  it('section 7 search responses become a page with a cursor from the last item', () => {
    const page = parseSearchResponse(
      { hits: { total: { value: 9 }, hits: [hit('c', 3), hit('b', 2), hit('a', 1)] } },
      2,
    );
    expect(page.items).toEqual([{ id: 'c' }, { id: 'b' }]);
    expect(page.hasNextPage).toBe(true);
    expect(page.totalCount).toBe(9);
    expect(decodeCursor(page.endCursor as string)).toEqual([2, 'b']);
    const empty = parseSearchResponse({ hits: { hits: [] } }, 2);
    expect(empty).toEqual({ items: [], hasNextPage: false });
  });

  it('section 7 aggregation responses become a StatsResult', () => {
    const result = parseStatsResponse({
      aggregations: {
        buckets: {
          buckets: [
            {
              key: Date.parse('2026-11-15T10:00:00Z'),
              doc_count: 3,
              byStatus: {
                buckets: [
                  { key: 'ok', doc_count: 2 },
                  { key: 'error', doc_count: 1 },
                ],
              },
              byDirection: { buckets: [{ key: 'in', doc_count: 3 }] },
              byKind: {
                kinds: {
                  buckets: [
                    { key: 'file', directions: { buckets: [{ key: 'in', doc_count: 1 }] } },
                    { key: 'document', directions: { buckets: [{ key: 'in', doc_count: 1 }] } },
                  ],
                },
              },
              filesSent: { doc_count: 0 },
              ackOverdue: { doc_count: 1 },
            },
            {
              key: 0,
              doc_count: 0,
              byStatus: { buckets: [] },
              byDirection: { buckets: [] },
              byKind: { kinds: { buckets: [] } },
              filesSent: { doc_count: 0 },
              ackOverdue: { doc_count: 0 },
            },
          ],
        },
        errorsByCode: { buckets: [{ key: 'PARSE_SYNTAX', doc_count: 1 }] },
      },
    });
    expect(result).toEqual({
      buckets: [
        {
          start: '2026-11-15T10:00:00.000Z',
          byStatus: { ok: 2, error: 1 },
          byDirection: { in: 3 },
          total: 3,
          byKindDirection: { 'file:in': 1, 'document:in': 1 },
          filesSent: 0,
          ackOverdue: 1,
        },
      ],
      errorsByCode: { PARSE_SYNTAX: 1 },
    });
  });

  it('CR-033 partner terms of both directions merge into the top N partners', () => {
    const partners = (rows: [string, number, number][]) => ({
      partners: {
        buckets: rows.map(([key, n, e]) => ({ key, doc_count: n, errors: { doc_count: e } })),
      },
    });
    const body = {
      aggregations: {
        buckets: { buckets: [] },
        errorsByCode: { buckets: [] },
        partnersIn: partners([
          ['p1', 5, 1],
          ['p2', 2, 0],
          ['p3', 3, 0],
        ]),
        partnersOut: partners([
          ['p2', 1, 1],
          ['p4', 3, 0],
        ]),
      },
    };
    expect(parseStatsResponse(body, 3).byPartner).toEqual([
      { partnerId: 'p1', in: 5, out: 0, errors: 1 },
      { partnerId: 'p2', in: 2, out: 1, errors: 1 },
      { partnerId: 'p3', in: 3, out: 0, errors: 0 },
    ]);
    expect(parseStatsResponse(body)).not.toHaveProperty('byPartner');
  });

  it('section 7 unexpected responses fail with INTERNAL', () => {
    expect(() => parseSearchResponse({ hits: 1 }, 1)).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
    expect(() => parseStatsResponse({})).toThrow(expect.objectContaining({ code: 'INTERNAL' }));
  });
});
