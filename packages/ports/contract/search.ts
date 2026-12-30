import { randomUUID } from 'node:crypto';
import type { Direction, ErrorCode, Status } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ArtifactFilter,
  ArtifactIndexDoc,
  KindDirection,
  PartnerCount,
  SearchIndex,
  StatsBucket,
  StatsResult,
  StatsSpec,
} from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface SearchIndexHarness {
  /** Documents must be visible to `query` and `aggregate` once `upsert` resolves. */
  index: SearchIndex;
}

type DocFields = Partial<Omit<ArtifactIndexDoc, 'tenantId' | 'id'>>;

const WINDOW = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
const BASE_CREATED = '2026-11-15T10:00:00.000Z';

/** A minimal index document; every test uses fresh random tenant and artifact ids. */
export function makeIndexDoc(
  tenantId: string,
  fields: DocFields = {},
  id: string = randomUUID(),
): ArtifactIndexDoc {
  const createdAt = fields.createdAt ?? BASE_CREATED;
  return {
    tenantId,
    id,
    kind: 'document',
    direction: 'in',
    stage: 'parsed',
    status: 'ok',
    test: false,
    runId: '0190a000-0000-7000-8000-0000000000f1',
    parentIds: [],
    attempt: 0,
    ackState: 'none',
    version: 1,
    createdAt,
    updatedAt: createdAt,
    ...fields,
  };
}

interface FilterCase {
  name: string;
  filter: Omit<Partial<ArtifactFilter>, 'from' | 'to'> &
    Partial<Pick<ArtifactFilter, 'from' | 'to'>>;
  /** Documents the filter must return. */
  match: DocFields[];
  /** Documents that differ only in the filtered field and must not be returned. */
  other: DocFields[];
}

/** One case per `ArtifactFilter` field of section 13 (several for fields with modes). */
export const FILTER_CASES: readonly FilterCase[] = [
  {
    name: 'kind',
    filter: { kind: 'file' },
    match: [{ kind: 'file' }],
    other: [{ kind: 'document' }],
  },
  {
    name: 'direction',
    filter: { direction: 'out' },
    match: [{ direction: 'out' }],
    other: [{ direction: 'in' }],
  },
  {
    name: 'stage',
    filter: { stage: ['parsed', 'sent'] },
    match: [{ stage: 'parsed' }, { stage: 'sent' }],
    other: [{ stage: 'received' }, { stage: 'translated' }],
  },
  {
    name: 'status',
    filter: { status: ['error', 'discarded'] },
    match: [{ status: 'error' }, { status: 'discarded' }],
    other: [{ status: 'ok' }, { status: 'queued' }],
  },
  {
    name: 'partnerId (from or to partner)',
    filter: { partnerId: 'partner-1' },
    match: [{ fromPartnerId: 'partner-1' }, { toPartnerId: 'partner-1' }],
    other: [{ fromPartnerId: 'partner-2' }, { toPartnerId: 'partner-2' }, {}],
  },
  {
    name: 'routeId',
    filter: { routeId: 'route-1' },
    match: [{ routeId: 'route-1' }],
    other: [{ routeId: 'route-2' }, {}],
  },
  {
    name: 'channelId',
    filter: { channelId: 'channel-1' },
    match: [{ channelId: 'channel-1' }],
    other: [{ channelId: 'channel-2' }, {}],
  },
  {
    name: 'messageType',
    filter: { messageType: 'ORDERS' },
    match: [{ messageType: 'ORDERS' }],
    other: [{ messageType: 'INVOIC' }, {}],
  },
  {
    name: 'businessRef exact, case-insensitive',
    filter: { businessRef: 'po-1001' },
    match: [{ businessRef: 'PO-1001' }, { businessRef: 'po-1001' }],
    other: [{ businessRef: 'PO-10010' }, { businessRef: 'PO-100' }, {}],
  },
  {
    name: 'businessRef prefix, case-insensitive',
    filter: { businessRef: 'Po-10*' },
    match: [{ businessRef: 'PO-1001' }, { businessRef: 'po-1099' }],
    other: [{ businessRef: 'PO-200' }, { businessRef: 'XPO-10' }, {}],
  },
  {
    name: 'controlRef exact, case-insensitive',
    filter: { controlRef: 'abc000123' },
    match: [{ controlRef: 'ABC000123' }],
    other: [{ controlRef: 'ABC0001234' }, {}],
  },
  {
    name: 'controlRef prefix, case-insensitive',
    filter: { controlRef: 'ABC*' },
    match: [{ controlRef: 'abc000123' }, { controlRef: 'ABC9' }],
    other: [{ controlRef: 'XABC1' }, {}],
  },
  {
    name: 'filename partial text',
    filter: { filename: 'Orders' },
    match: [{ filename: 'ACME_ORDERS_20261115.edi' }, { filename: 'orders.csv' }],
    other: [{ filename: 'ACME_INVOIC_20261115.edi' }, { filename: 'preorders.csv' }, {}],
  },
  { name: 'test true', filter: { test: true }, match: [{ test: true }], other: [{ test: false }] },
  {
    name: 'test false',
    filter: { test: false },
    match: [{ test: false }],
    other: [{ test: true }],
  },
  {
    name: 'ackState',
    filter: { ackState: ['overdue', 'rejected'] },
    match: [{ ackState: 'overdue' }, { ackState: 'rejected' }],
    other: [{ ackState: 'none' }, { ackState: 'accepted' }],
  },
  {
    name: 'from inclusive, to exclusive on createdAt',
    filter: { from: '2026-11-10T00:00:00.000Z', to: '2026-11-11T00:00:00.000Z' },
    match: [{ createdAt: '2026-11-10T00:00:00.000Z' }, { createdAt: '2026-11-10T23:59:59.999Z' }],
    other: [{ createdAt: '2026-11-09T23:59:59.999Z' }, { createdAt: '2026-11-11T00:00:00.000Z' }],
  },
];

const ids = (docs: readonly ArtifactIndexDoc[]) => docs.map((d) => d.id).sort();

function bucketStart(createdAt: string, bucket: StatsSpec['bucket']): string {
  const iso = new Date(createdAt).toISOString();
  return bucket === 'hour' ? `${iso.slice(0, 13)}:00:00.000Z` : `${iso.slice(0, 10)}T00:00:00.000Z`;
}

const isChunk = (d: ArtifactIndexDoc) =>
  d.kind === 'file' && d.direction === 'in' && d.parentIds.length > 0;

/** The statistics computed directly from documents, for comparison with `aggregate`. */
export function expectedStats(docs: readonly ArtifactIndexDoc[], spec: StatsSpec): StatsResult {
  const scope = spec.partnerIds === undefined ? undefined : new Set(spec.partnerIds);
  const inScope = (partnerId: string | undefined) =>
    scope === undefined || (partnerId !== undefined && scope.has(partnerId));
  const inWindow = docs.filter(
    (d) =>
      Date.parse(d.createdAt) >= Date.parse(spec.from) &&
      Date.parse(d.createdAt) < Date.parse(spec.to) &&
      (inScope(d.fromPartnerId) || inScope(d.toPartnerId)),
  );
  const byStart = new Map<string, StatsBucket>();
  const errorsByCode: Partial<Record<ErrorCode, number>> = {};
  const partners = new Map<string, PartnerCount>();
  for (const d of inWindow) {
    const start = bucketStart(d.createdAt, spec.bucket);
    const b = byStart.get(start) ?? {
      start,
      byStatus: {},
      byDirection: {},
      total: 0,
      byKindDirection: {},
      filesSent: 0,
      ackOverdue: 0,
    };
    b.total += 1;
    b.byStatus[d.status] = (b.byStatus[d.status] ?? 0) + 1;
    b.byDirection[d.direction] = (b.byDirection[d.direction] ?? 0) + 1;
    if (!isChunk(d)) {
      const kd: KindDirection = `${d.kind}:${d.direction}`;
      b.byKindDirection[kd] = (b.byKindDirection[kd] ?? 0) + 1;
      const partnerId = d.direction === 'in' ? d.fromPartnerId : d.toPartnerId;
      // REQ-SEC-015: a scoped breakdown names only partners in the scope.
      if (partnerId !== undefined && inScope(partnerId)) {
        const c = partners.get(partnerId) ?? { partnerId, in: 0, out: 0, errors: 0 };
        c[d.direction] += 1;
        if (d.status === 'error') c.errors += 1;
        partners.set(partnerId, c);
      }
    }
    if (d.kind === 'file' && d.direction === 'out' && d.stage === 'sent') b.filesSent += 1;
    if (d.ackState === 'overdue') b.ackOverdue += 1;
    byStart.set(start, b);
    if (d.error !== undefined) errorsByCode[d.error.code] = (errorsByCode[d.error.code] ?? 0) + 1;
  }
  const buckets = [...byStart.values()].sort((a, b) => (a.start < b.start ? -1 : 1));
  const result: StatsResult = { buckets, errorsByCode };
  if (spec.topPartners !== undefined) {
    result.byPartner = [...partners.values()]
      .sort((a, b) => b.in + b.out - (a.in + a.out) || (a.partnerId < b.partnerId ? -1 : 1))
      .slice(0, spec.topPartners);
  }
  return result;
}

/** REQ-ARC-003 shared SearchIndex suite (section 7, REQ-SRCH-002, REQ-SEC-001). */
export function describeSearchIndex(
  name: string,
  makeIndex: AdapterFactory<SearchIndexHarness>,
  cleanup: AdapterCleanup<SearchIndexHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 SearchIndex contract: ${name}`, () => {
    let h: SearchIndexHarness;
    let tenantA: string;
    let tenantB: string;
    beforeEach(async () => {
      h = await makeIndex();
      tenantA = randomUUID();
      tenantB = randomUUID();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    function seedCase(tenantId: string, c: FilterCase) {
      const match = c.match.map((f) => makeIndexDoc(tenantId, f));
      const other = c.other.map((f) => makeIndexDoc(tenantId, f));
      return { match, other };
    }
    const filterOf = (c: FilterCase): ArtifactFilter => ({ ...WINDOW, ...c.filter });

    it.each(FILTER_CASES)('REQ-API-011 every filter in ArtifactFilter served: $name', async (c) => {
      const { match, other } = seedCase(tenantA, c);
      await h.index.upsert([...other, ...match]);
      const page = await h.index.query(tenantA, filterOf(c), { first: 100 });
      expect(ids(page.items)).toEqual(ids(match));
      expect(page.totalCount ?? page.items.length).toBe(match.length);
      expect(page.hasNextPage).toBe(false);
    });

    it.each(FILTER_CASES)(
      'REQ-SEC-001 REQ-SRCH-002 tenant B never sees tenant A: $name',
      async (c) => {
        const a = seedCase(tenantA, c);
        const b = seedCase(tenantB, c);
        await h.index.upsert([...a.match, ...a.other, ...b.match, ...b.other]);
        const forA = await h.index.query(tenantA, filterOf(c), { first: 100 });
        const forB = await h.index.query(tenantB, filterOf(c), { first: 100 });
        expect(ids(forA.items)).toEqual(ids(a.match));
        expect(ids(forB.items)).toEqual(ids(b.match));
        const stranger = await h.index.query(randomUUID(), filterOf(c), { first: 100 });
        expect(stranger.items).toEqual([]);
      },
    );

    it('REQ-API-011 a filter with only from and to returns every document in the window', async () => {
      const docs = [makeIndexDoc(tenantA), makeIndexDoc(tenantA, { kind: 'file' })];
      await h.index.upsert(docs);
      const page = await h.index.query(tenantA, WINDOW, {});
      expect(ids(page.items)).toEqual(ids(docs));
    });

    it('REQ-API-011 empty filter arrays add no constraint', async () => {
      const docs = [makeIndexDoc(tenantA), makeIndexDoc(tenantA, { status: 'error' })];
      await h.index.upsert(docs);
      const page = await h.index.query(
        tenantA,
        { ...WINDOW, status: [], stage: [], ackState: [] },
        {},
      );
      expect(ids(page.items)).toEqual(ids(docs));
    });

    it('REQ-API-011 combined filters must all match', async () => {
      const hit = makeIndexDoc(tenantA, {
        direction: 'out',
        status: 'error',
        messageType: 'ORDERS',
      });
      const docs = [
        hit,
        makeIndexDoc(tenantA, { direction: 'in', status: 'error', messageType: 'ORDERS' }),
        makeIndexDoc(tenantA, { direction: 'out', status: 'ok', messageType: 'ORDERS' }),
      ];
      await h.index.upsert(docs);
      const page = await h.index.query(
        tenantA,
        { ...WINDOW, direction: 'out', status: ['error'], messageType: 'ORDERS' },
        {},
      );
      expect(ids(page.items)).toEqual([hit.id]);
    });

    it('section 7 query returns the indexed document without payload fields', async () => {
      const doc = makeIndexDoc(tenantA, {
        filename: 'in.edi',
        error: { code: 'PARSE_SYNTAX', message: 'bad', details: { segment: 'UNH', line: 3 } },
        parentIds: ['0190a000-0000-7000-8000-0000000000aa'],
      });
      await h.index.upsert([doc]);
      const page = await h.index.query(tenantA, WINDOW, {});
      expect(page.items).toEqual([doc]);
      expect(page.items[0]).not.toHaveProperty('blob');
      expect(page.items[0]).not.toHaveProperty('tree');
    });

    it('section 7 external versioning: version 3 then version 2 leaves version 3', async () => {
      const id = randomUUID();
      const v3 = makeIndexDoc(tenantA, { version: 3, status: 'ok', stage: 'translated' }, id);
      const v2 = makeIndexDoc(tenantA, { version: 2, status: 'error', stage: 'parsed' }, id);
      await h.index.upsert([v3]);
      await h.index.upsert([v2]);
      const page = await h.index.query(tenantA, WINDOW, {});
      expect(page.items).toEqual([v3]);
      const v4 = makeIndexDoc(tenantA, { version: 4, status: 'superseded' }, id);
      await h.index.upsert([v4]);
      expect((await h.index.query(tenantA, WINDOW, {})).items).toEqual([v4]);
    });

    it('section 7 upsert of no documents is a no-op', async () => {
      await h.index.upsert([]);
      expect((await h.index.query(tenantA, WINDOW, {})).items).toEqual([]);
    });

    it('section 7 paging visits every document once, newest first, across two monthly indices', async () => {
      const window = { from: '2026-10-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
      const created = [
        '2026-10-03T08:00:00.000Z',
        '2026-10-20T12:30:00.000Z',
        '2026-10-31T23:59:59.999Z',
        '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z',
        '2026-11-15T10:00:00.000Z',
      ];
      const docs = created.map((createdAt) => makeIndexDoc(tenantA, { createdAt }));
      await h.index.upsert(docs);
      await h.index.upsert([makeIndexDoc(tenantB, { createdAt: '2026-11-02T00:00:00.000Z' })]);
      const expected = [...docs]
        .sort((a, b) =>
          a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? 1 : -1,
        )
        .map((d) => d.id);

      const seen: string[] = [];
      let after: string | undefined;
      let pages = 0;
      for (;;) {
        const page = await h.index.query(
          tenantA,
          window,
          after === undefined ? { first: 2 } : { first: 2, after },
        );
        pages += 1;
        expect(page.items.length).toBeLessThanOrEqual(2);
        if (page.totalCount !== undefined) expect(page.totalCount).toBe(docs.length);
        seen.push(...page.items.map((d) => d.id));
        if (!page.hasNextPage) break;
        expect(page.endCursor).toBeTypeOf('string');
        after = page.endCursor;
      }
      expect(pages).toBe(4);
      expect(seen).toEqual(expected);
    });

    it('section 7 a page past the end is empty', async () => {
      await h.index.upsert([makeIndexDoc(tenantA)]);
      const first = await h.index.query(tenantA, WINDOW, { first: 1 });
      expect(first.hasNextPage).toBe(false);
      expect(first.endCursor).toBeTypeOf('string');
      const next = await h.index.query(tenantA, WINDOW, {
        first: 1,
        after: first.endCursor as string,
      });
      expect(next.items).toEqual([]);
      expect(next.hasNextPage).toBe(false);
    });

    it('section 7 filename matches a substring token, refs match case-insensitively', async () => {
      const file = makeIndexDoc(tenantA, {
        filename: 'ACME-Orders_20261115.EDI',
        businessRef: 'PO-ABC-77',
        controlRef: 'ICN000000042',
      });
      await h.index.upsert([file, makeIndexDoc(tenantA, { filename: 'other.csv' })]);
      for (const filter of [
        { filename: 'orders' },
        { filename: '20261115' },
        { filename: 'edi' },
        { filename: 'acme orders' },
        { businessRef: 'po-abc-77' },
        { businessRef: 'PO-ABC-77' },
        { businessRef: 'pO-aBc*' },
        { controlRef: 'icn000000042' },
        { controlRef: 'Icn0000*' },
      ]) {
        const page = await h.index.query(tenantA, { ...WINDOW, ...filter }, {});
        expect(ids(page.items), JSON.stringify(filter)).toEqual([file.id]);
      }
      for (const filter of [
        { filename: 'ord' },
        { filename: 'orders invoic' },
        { businessRef: 'po-abc' },
      ]) {
        const page = await h.index.query(tenantA, { ...WINDOW, ...filter }, {});
        expect(page.items, JSON.stringify(filter)).toEqual([]);
      }
    });

    describe('aggregate', () => {
      const STATS_FROM = '2026-11-14T00:00:00.000Z';
      const STATS_TO = '2026-11-16T00:00:00.000Z';
      const statuses: Status[] = ['ok', 'error', 'queued', 'discarded'];
      const directions: Direction[] = ['in', 'out'];
      const codes: ErrorCode[] = ['PARSE_SYNTAX', 'PARTNER_UNKNOWN', 'MAPPING_FAILED'];

      function seedStats(tenantId: string): ArtifactIndexDoc[] {
        const docs: ArtifactIndexDoc[] = [];
        const hours = [
          '2026-11-14T00',
          '2026-11-14T09',
          '2026-11-14T23',
          '2026-11-15T09',
          '2026-11-15T10',
        ];
        let n = 0;
        for (const hour of hours) {
          for (let i = 0; i < 5; i++) {
            n += 1;
            const status = statuses[n % statuses.length] as Status;
            const direction = directions[n % 2] as Direction;
            const partner = `p${n % 3}`;
            const fields: DocFields = {
              createdAt: `${hour}:${String((i * 11) % 60).padStart(2, '0')}:07.000Z`,
              status,
              direction,
              kind: n % 3 === 0 ? 'document' : 'file',
              stage: n % 4 === 1 ? 'sent' : 'parsed',
              ackState: n % 5 === 0 ? 'overdue' : 'none',
              // CR-033: every seventh document is a chunk file (an inbound file with a parent).
              parentIds: n % 7 === 0 ? [randomUUID()] : [],
              ...(n % 6 === 5
                ? {}
                : direction === 'in'
                  ? { fromPartnerId: partner }
                  : { toPartnerId: partner }),
            };
            if (status === 'error') {
              fields.error = { code: codes[n % codes.length] as ErrorCode, message: 'failed' };
            }
            docs.push(makeIndexDoc(tenantId, fields));
          }
        }
        // Outside the window on both sides.
        docs.push(
          makeIndexDoc(tenantId, {
            createdAt: '2026-11-13T23:59:59.999Z',
            status: 'error',
            error: { code: 'PARSE_SYNTAX', message: 'x' },
          }),
        );
        docs.push(
          makeIndexDoc(tenantId, {
            createdAt: STATS_TO,
            status: 'error',
            error: { code: 'PARSE_SYNTAX', message: 'x' },
          }),
        );
        return docs;
      }

      it.each(['hour', 'day'] as const)(
        'section 7 aggregate per %s equals counts computed from the documents',
        async (bucket) => {
          const docs = seedStats(tenantA);
          await h.index.upsert(docs);
          const spec: StatsSpec = { from: STATS_FROM, to: STATS_TO, bucket };
          const result = await h.index.aggregate(tenantA, spec);
          const expected = expectedStats(docs, spec);
          expect(result).toEqual(expected);
          expect(result.buckets.length).toBe(bucket === 'hour' ? 5 : 2);
          expect(Object.values(result.errorsByCode).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
        },
      );

      it('REQ-SEC-001 REQ-SRCH-002 aggregate counts only the requested tenant', async () => {
        const a = seedStats(tenantA);
        const b = seedStats(tenantB).slice(0, 7);
        await h.index.upsert([...a, ...b]);
        const spec: StatsSpec = { from: STATS_FROM, to: STATS_TO, bucket: 'day' };
        expect(await h.index.aggregate(tenantA, spec)).toEqual(expectedStats(a, spec));
        expect(await h.index.aggregate(tenantB, spec)).toEqual(expectedStats(b, spec));
        expect(await h.index.aggregate(randomUUID(), spec)).toEqual({
          buckets: [],
          errorsByCode: {},
        });
      });

      it('CR-033 aggregate counts kind by direction without chunks, sent files and overdue acks', async () => {
        const docs = seedStats(tenantA);
        await h.index.upsert(docs);
        const spec: StatsSpec = { from: STATS_FROM, to: STATS_TO, bucket: 'day' };
        const result = await h.index.aggregate(tenantA, spec);
        const sum = (pick: (b: StatsBucket) => number) =>
          result.buckets.reduce((n, b) => n + pick(b), 0);
        const inWindow = docs.filter((d) => d.createdAt >= STATS_FROM && d.createdAt < STATS_TO);
        const chunks = inWindow.filter(isChunk).length;
        expect(chunks).toBeGreaterThan(0);
        expect(sum((b) => b.byKindDirection['file:in'] ?? 0)).toBe(
          inWindow.filter((d) => d.kind === 'file' && d.direction === 'in').length - chunks,
        );
        expect(sum((b) => b.filesSent)).toBeGreaterThan(0);
        expect(sum((b) => b.ackOverdue)).toBe(
          inWindow.filter((d) => d.ackState === 'overdue').length,
        );
        expect(result.byPartner).toBeUndefined();
      });

      it('CR-033 topPartners returns the top N partners over the window', async () => {
        const docs = seedStats(tenantA);
        await h.index.upsert(docs);
        for (const topPartners of [1, 2, 50]) {
          const spec: StatsSpec = { from: STATS_FROM, to: STATS_TO, bucket: 'hour', topPartners };
          const result = await h.index.aggregate(tenantA, spec);
          expect(result).toEqual(expectedStats(docs, spec));
          expect(result.byPartner).toHaveLength(Math.min(topPartners, 3));
        }
        await expectSpurError(
          h.index.aggregate(tenantA, {
            from: STATS_FROM,
            to: STATS_TO,
            bucket: 'day',
            topPartners: 51,
          }),
          'FIELD_INVALID',
        );
      });
    });

    describe('partnerIds (REQ-SEC-015)', () => {
      const P1 = 'partner-1';
      const P2 = 'partner-2';
      const P3 = 'partner-3';

      function seedScope(tenantId: string) {
        const inScope = [
          makeIndexDoc(tenantId, { fromPartnerId: P1, createdAt: '2026-11-15T10:00:00.000Z' }),
          // Counted under P3 in a breakdown (inbound), but in scope through its receiver.
          makeIndexDoc(tenantId, {
            fromPartnerId: P3,
            toPartnerId: P1,
            createdAt: '2026-11-15T11:00:00.000Z',
          }),
          makeIndexDoc(tenantId, {
            fromPartnerId: P3,
            toPartnerId: P2,
            direction: 'out',
            createdAt: '2026-11-15T12:00:00.000Z',
          }),
        ];
        const outOfScope = [
          makeIndexDoc(tenantId, { fromPartnerId: P3, createdAt: '2026-11-15T10:30:00.000Z' }),
          makeIndexDoc(tenantId, { toPartnerId: P3, createdAt: '2026-11-15T11:30:00.000Z' }),
          // Q-966: an artifact with no known partner is out of every scope.
          makeIndexDoc(tenantId, { createdAt: '2026-11-15T12:30:00.000Z' }),
        ];
        return { inScope, outOfScope };
      }

      it('REQ-SEC-015 REQ-SRCH-002 WP-806 AC1 AC4 partnerIds matches a from or to partner in the list, with totals and cursors on the scoped set', async () => {
        const { inScope, outOfScope } = seedScope(tenantA);
        await h.index.upsert([...outOfScope, ...inScope]);
        const filter = { ...WINDOW, partnerIds: [P1, P2] };
        const all = await h.index.query(tenantA, filter, { first: 100 });
        expect(ids(all.items)).toEqual(ids(inScope));
        expect(all.totalCount ?? all.items.length).toBe(inScope.length);
        const seen: string[] = [];
        let after: string | undefined;
        for (let n = 0; n < 10; n++) {
          const page = await h.index.query(
            tenantA,
            filter,
            after === undefined ? { first: 1 } : { first: 1, after },
          );
          if (page.totalCount !== undefined) expect(page.totalCount).toBe(inScope.length);
          seen.push(...page.items.map((d) => d.id));
          if (!page.hasNextPage) break;
          after = page.endCursor;
        }
        expect(seen.sort()).toEqual(ids(inScope));
      });

      it('REQ-SEC-015 WP-806 AC1 partnerId and partnerIds together must both hold', async () => {
        const { inScope, outOfScope } = seedScope(tenantA);
        await h.index.upsert([...outOfScope, ...inScope]);
        const both = await h.index.query(
          tenantA,
          { ...WINDOW, partnerIds: [P2], partnerId: P1 },
          {},
        );
        expect(both.items).toEqual([]);
        const narrowed = await h.index.query(
          tenantA,
          { ...WINDOW, partnerIds: [P1, P2], partnerId: P3 },
          {},
        );
        expect(ids(narrowed.items)).toEqual(ids(inScope.filter((d) => d.fromPartnerId === P3)));
      });

      it('REQ-SEC-015 WP-806 AC1 an empty partnerIds list matches nothing, and more than 500 are refused', async () => {
        const { inScope, outOfScope } = seedScope(tenantA);
        await h.index.upsert([...outOfScope, ...inScope]);
        const none = await h.index.query(tenantA, { ...WINDOW, partnerIds: [] }, {});
        expect(none.items).toEqual([]);
        const stats = await h.index.aggregate(tenantA, {
          ...WINDOW,
          bucket: 'day',
          partnerIds: [],
        });
        expect(stats.buckets).toEqual([]);
        const many = Array.from({ length: 501 }, (_, i) => `p-${i}`);
        await expectSpurError(
          h.index.query(tenantA, { ...WINDOW, partnerIds: many }, {}),
          'FIELD_INVALID',
        );
        await expectSpurError(
          h.index.aggregate(tenantA, { ...WINDOW, bucket: 'day', partnerIds: many }),
          'FIELD_INVALID',
        );
      });

      it('REQ-SEC-015 REQ-SEC-001 WP-806 AC1 aggregate counts only the scoped set, and topPartners names only partners in scope', async () => {
        const { inScope, outOfScope } = seedScope(tenantA);
        const other = seedScope(tenantB);
        await h.index.upsert([...outOfScope, ...inScope, ...other.inScope]);
        const spec: StatsSpec = {
          ...WINDOW,
          bucket: 'hour',
          topPartners: 10,
          partnerIds: [P1, P2],
        };
        const result = await h.index.aggregate(tenantA, spec);
        expect(result).toEqual(expectedStats([...outOfScope, ...inScope], spec));
        expect(result.buckets.reduce((n, b) => n + b.total, 0)).toBe(inScope.length);
        expect(result.byPartner?.map((p) => p.partnerId).sort()).toEqual([P1, P2]);
      });
    });

    it('CR-033 query leaves chunk files out unless includeChunks is set', async () => {
      const parent = makeIndexDoc(tenantA, { kind: 'file', direction: 'in' });
      const chunk = makeIndexDoc(tenantA, {
        kind: 'file',
        direction: 'in',
        parentIds: [parent.id],
      });
      const outFile = makeIndexDoc(tenantA, {
        kind: 'file',
        direction: 'out',
        parentIds: [parent.id],
      });
      const doc = makeIndexDoc(tenantA, { parentIds: [chunk.id] });
      await h.index.upsert([parent, chunk, outFile, doc]);
      const without = await h.index.query(tenantA, { ...WINDOW, kind: 'file' }, {});
      expect(ids(without.items)).toEqual(ids([parent, outFile]));
      expect(without.totalCount ?? without.items.length).toBe(2);
      const all = await h.index.query(tenantA, { ...WINDOW, includeChunks: true }, {});
      expect(ids(all.items)).toEqual(ids([parent, chunk, outFile, doc]));
      expect(ids((await h.index.query(tenantA, WINDOW, {})).items)).toEqual(
        ids([parent, outFile, doc]),
      );
    });

    it('REQ-SRCH-002 invalid filters, cursors and specs are rejected', async () => {
      await expectSpurError(
        h.index.query(tenantA, { from: WINDOW.to, to: WINDOW.from }, {}),
        'FIELD_INVALID',
      );
      await expectSpurError(
        h.index.query(tenantA, WINDOW, { after: 'not-a-cursor' }),
        'FIELD_INVALID',
      );
      await expectSpurError(h.index.query(tenantA, WINDOW, { first: 0 }), 'FIELD_INVALID');
      await expectSpurError(h.index.query('', WINDOW, {}), 'FIELD_INVALID');
      await expectSpurError(
        h.index.aggregate(tenantA, { from: WINDOW.to, to: WINDOW.from, bucket: 'day' }),
        'FIELD_INVALID',
      );
    });
  });
}
