import { describe, expect, it } from 'vitest';
import type { TraceSearchQuery } from '../src/gql/graphql';
import { partnersFor, rootPartners, type TraceData } from '../src/lib/trace.ts';
import {
  artifactLabel,
  isUuid,
  mergeSearch,
  type SearchRow,
  searchText,
  searchVariables,
} from '../src/lib/trace-search.ts';
import { ACME, GLOBEX, MOCK_TRACE, node, RETAILCO } from './trace-fixture.ts';

// WP-843: the pure halves of the Trace landing page search (AC2, AC3) and the received file's
// partners derived from its documents (AC8, Q-1047).

const doc = (id: string, from: typeof RETAILCO | null, to: typeof ACME | null) =>
  node(id, {
    kind: 'DOCUMENT',
    direction: 'IN',
    stage: 'PARSED',
    status: 'OK',
    fromPartner: from,
    toPartner: to,
  });
const file = node('root', { kind: 'FILE', direction: 'IN', stage: 'RECEIVED', status: 'OK' });
const trace = (...nodes: TraceData['nodes']): TraceData => ({
  root: { id: 'root' },
  nodes: [file, ...nodes],
  edges: nodes.map((n) => ({ parentId: 'root', childId: n.id })),
});

describe('WP-843 AC8 Q-1047 rootPartners', () => {
  it('WP-843 AC8 Q-1047 a root with partners of its own is returned unchanged', () => {
    const t = trace(doc('d1', GLOBEX, ACME));
    t.nodes[0] = { ...file, fromPartner: RETAILCO, toPartner: null };
    expect(rootPartners(t)).toEqual({ kind: 'stored', from: RETAILCO, to: null });
  });

  it('WP-843 AC8 Q-1047 two inbound documents RetailCo → Acme derive RetailCo → Acme', () => {
    expect(rootPartners(trace(doc('d1', RETAILCO, ACME), doc('d2', RETAILCO, ACME)))).toEqual({
      kind: 'derived',
      from: RETAILCO,
      to: ACME,
    });
    expect(rootPartners(MOCK_TRACE)).toEqual({ kind: 'derived', from: RETAILCO, to: ACME });
  });

  it('WP-843 AC8 Q-1047 documents from RetailCo and from Globex give several', () => {
    expect(rootPartners(trace(doc('d1', RETAILCO, ACME), doc('d2', GLOBEX, ACME)))).toEqual({
      kind: 'several',
    });
    expect(rootPartners(trace(doc('d1', RETAILCO, ACME), doc('d2', RETAILCO, GLOBEX)))).toEqual({
      kind: 'several',
    });
  });

  it('WP-843 AC8 Q-1047 an unknown sender on one document and RetailCo on another give several', () => {
    expect(rootPartners(trace(doc('d1', null, ACME), doc('d2', RETAILCO, ACME)))).toEqual({
      kind: 'several',
    });
  });

  it('WP-843 AC8 Q-1047 one known side is enough to derive the pair', () => {
    expect(rootPartners(trace(doc('d1', RETAILCO, null), doc('d2', RETAILCO, null)))).toEqual({
      kind: 'derived',
      from: RETAILCO,
      to: null,
    });
  });

  it('WP-843 AC8 Q-1047 no documents, or documents without partners, give none', () => {
    expect(rootPartners(trace())).toEqual({ kind: 'none' });
    expect(rootPartners(trace(doc('d1', null, null), doc('d2', null, null)))).toEqual({
      kind: 'none',
    });
    // A trace whose root node is missing has nothing to show either.
    expect(rootPartners({ ...trace(doc('d1', RETAILCO, ACME)), root: { id: 'gone' } })).toEqual({
      kind: 'none',
    });
  });

  it('WP-843 AC8 Q-1047 outbound documents and outbound files are ignored', () => {
    const out = (id: string, kind: 'DOCUMENT' | 'FILE') =>
      node(id, {
        kind,
        direction: 'OUT',
        stage: kind === 'FILE' ? 'SENT' : 'TRANSLATED',
        status: 'OK',
        fromPartner: ACME,
        toPartner: GLOBEX,
      });
    expect(rootPartners(trace(doc('d1', RETAILCO, ACME), out('o1', 'DOCUMENT')))).toEqual({
      kind: 'derived',
      from: RETAILCO,
      to: ACME,
    });
    expect(rootPartners(trace(out('o1', 'DOCUMENT'), out('o2', 'FILE')))).toEqual({
      kind: 'none',
    });
  });

  it('WP-843 AC9 Q-1047 only the root takes the derived partners; other nodes show their own', () => {
    const t = trace(doc('d1', RETAILCO, ACME));
    const root = { id: 'root', partners: rootPartners(t) };
    expect(partnersFor(t.nodes[0] as never, root)).toEqual({
      kind: 'derived',
      from: RETAILCO,
      to: ACME,
    });
    expect(partnersFor(t.nodes[1] as never, root)).toEqual({
      kind: 'stored',
      from: RETAILCO,
      to: ACME,
    });
    expect(partnersFor(t.nodes[1] as never, undefined)).toEqual({
      kind: 'stored',
      from: RETAILCO,
      to: ACME,
    });
  });
});

const row = (id: string, createdAt: string, extra: Partial<SearchRow> = {}): SearchRow => ({
  id,
  kind: 'DOCUMENT',
  direction: 'IN',
  status: 'OK',
  businessRef: 'PO-4711',
  controlRef: null,
  filename: null,
  createdAt,
  fromPartner: RETAILCO,
  toPartner: ACME,
  ...extra,
});
const conn = (rows: SearchRow[], more = false) => ({
  pageInfo: { hasNextPage: more },
  edges: rows.map((node) => ({ node })),
});

describe('WP-843 AC2 search merge', () => {
  it('REQ-WEB-010 WP-843 AC2 results are deduplicated by id and listed newest first', () => {
    const a = row('a', '2026-12-21T08:00:00.000Z');
    const b = row('b', '2026-12-21T09:00:00.000Z', { controlRef: '17' });
    const c = row('c', '2026-12-21T10:00:00.000Z', { filename: 'po.edi' });
    const data: TraceSearchQuery = {
      byRef: conn([a, b]),
      byControl: conn([b]),
      byFile: conn([c, a]),
      byId: null,
    };
    expect(mergeSearch(data)).toEqual({ rows: [c, b, a], more: false });
  });

  it('REQ-WEB-010 WP-843 AC2 the UUID lookup joins the list, once', () => {
    const a = row('a', '2026-12-21T08:00:00.000Z');
    expect(mergeSearch({ byRef: conn([]), byControl: conn([a]), byId: a })).toEqual({
      rows: [a],
      more: false,
    });
  });

  it('REQ-WEB-010 WP-843 AC2 any search with more than 20 matches flags more results', () => {
    const a = row('a', '2026-12-21T08:00:00.000Z');
    expect(mergeSearch({ byRef: conn([]), byControl: conn([a], true) }).more).toBe(true);
    expect(mergeSearch({ byRef: conn([]), byControl: conn([]), byFile: conn([], true) }).more).toBe(
      true,
    );
  });

  it('WP-843 AC2 a row names the artifact by filename, business ref or id', () => {
    expect(artifactLabel(row('a', 'x', { kind: 'FILE', filename: 'po.edi' }))).toBe(
      'Inbound file po.edi',
    );
    expect(artifactLabel(row('a', 'x', { direction: 'OUT' }))).toBe('Outbound document PO-4711');
    expect(artifactLabel(row('a', 'x', { businessRef: null }))).toBe('Inbound document a');
  });
});

describe('WP-843 AC3 search text', () => {
  it('REQ-WEB-005 WP-843 AC3 text is trimmed and searched only for 2 to 200 characters', () => {
    expect(searchText(null)).toBeNull();
    expect(searchText(' P ')).toBeNull();
    expect(searchText(' PO-4711 ')).toBe('PO-4711');
    expect(searchText('x'.repeat(200))).toHaveLength(200);
    expect(searchText('x'.repeat(201))).toBeNull();
  });

  it('REQ-WEB-010 WP-843 AC2 a UUID is also looked up by id; text with no letter skips filename', () => {
    const id = 'f7000000-0000-4000-8000-000000000003';
    expect(isUuid(id)).toBe(true);
    expect(isUuid(id.toUpperCase())).toBe(true);
    expect(isUuid('PO-4711')).toBe(false);
    const now = new Date('2026-12-30T12:00:00.000Z');
    expect(searchVariables(id, now)).toEqual({
      q: id,
      from: '2025-11-25T12:00:00.000Z',
      to: '2026-12-30T12:00:00.000Z',
      byFile: true,
      id,
      byId: true,
    });
    expect(searchVariables('--', now)).toMatchObject({ byFile: false, byId: false, id: '--' });
  });
});
