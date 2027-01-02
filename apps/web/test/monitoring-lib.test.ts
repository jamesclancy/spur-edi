import { describe, expect, it } from 'vitest';
import {
  artifactFilterFrom,
  bucketFor,
  bucketWindow,
  drillHref,
  listHref,
  rangeWindow,
  selectedRange,
  windowFrom,
} from '../src/lib/artifact-filter';
import { errorsById, mappingHref } from '../src/lib/error-links';
import { artifactItems, configItems, partnerDocumentItems, partnerItems } from '../src/lib/palette';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const P = (q: string) => new URLSearchParams(q);

describe('artifact filter in the URL', () => {
  it('REQ-WEB-005 reads every filter param, validated, under the screen base filter', () => {
    const filter = artifactFilterFrom(
      P(
        'status=ERROR,BOGUS,OK&stage=SENT&ackState=OVERDUE&partnerId=p1&routeId=r1&channelId=c1' +
          '&messageType=ORDERS&businessRef=PO-1&controlRef=17&filename=a.edi&test=true' +
          '&from=2026-12-20T00:00:00Z&to=2026-12-21T00:00:00Z',
      ),
      { direction: 'IN', kind: 'FILE' },
      NOW,
    );
    expect(filter).toEqual({
      from: '2026-12-20T00:00:00.000Z',
      to: '2026-12-21T00:00:00.000Z',
      status: ['ERROR', 'OK'],
      stage: ['SENT'],
      ackState: ['OVERDUE'],
      partnerId: 'p1',
      routeId: 'r1',
      channelId: 'c1',
      messageType: 'ORDERS',
      businessRef: 'PO-1',
      controlRef: '17',
      filename: 'a.edi',
      test: true,
      direction: 'IN',
      kind: 'FILE',
    });
  });

  it('REQ-WEB-005 the screen base wins, invalid values drop, and the default window is 24 hours', () => {
    const filter = artifactFilterFrom(
      P('status=OK&stage=NOPE&test=maybe&filename=%20'),
      { status: ['ERROR'] },
      NOW,
    );
    expect(filter).toEqual({
      ...rangeWindow('24h', NOW),
      status: ['ERROR'],
    });
    expect(filter.from).toBe('2026-12-20T12:00:00.000Z');
  });

  it('REQ-WEB-005 range presets and explicit windows', () => {
    expect(selectedRange(P(''))).toBe('24h');
    expect(selectedRange(P('range=7d'))).toBe('7d');
    expect(selectedRange(P('range=junk'))).toBe('24h');
    expect(selectedRange(P('from=2026-12-01T00:00:00Z'))).toBe('24h');
    expect(selectedRange(P('from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z'))).toBe('custom');
    expect(windowFrom(P('range=400d'), NOW).from).toBe('2025-11-16T12:00:00.000Z');
    expect(artifactFilterFrom(P('test=false'), {}, NOW).test).toBe(false);
  });

  it('section 14 drill links reproduce each Dashboard count over the same window', () => {
    const w = { from: '2026-12-21T00:00:00.000Z', to: '2026-12-21T12:00:00.000Z' };
    const q = `from=${encodeURIComponent(w.from)}&to=${encodeURIComponent(w.to)}`;
    expect(drillHref('acme', 'filesReceived', w)).toBe(`/t/acme/inbound?${q}`);
    expect(drillHref('acme', 'documents', w)).toBe(`/t/acme/documents?${q}`);
    expect(drillHref('acme', 'filesSent', w)).toBe(`/t/acme/outbound?${q}&stage=SENT`);
    expect(drillHref('acme', 'errors', w)).toBe(`/t/acme/errors?${q}`);
    expect(drillHref('acme', 'ackOverdue', w)).toBe(`/t/acme/outbound?${q}&ackState=OVERDUE`);
    // The link reads back into the filter that produced the number.
    const url = new URL(drillHref('acme', 'ackOverdue', w), 'http://x');
    expect(artifactFilterFrom(url.searchParams, { direction: 'OUT', kind: 'FILE' }, NOW)).toEqual({
      ...w,
      ackState: ['OVERDUE'],
      direction: 'OUT',
      kind: 'FILE',
    });
    expect(listHref('acme', 'runs', { a: undefined })).toBe('/t/acme/runs');
  });

  it('section 14 series buckets map to inclusive artifact windows', () => {
    expect(bucketFor(rangeWindow('24h', NOW))).toBe('HOUR');
    expect(bucketFor(rangeWindow('7d', NOW))).toBe('DAY');
    expect(bucketWindow('2026-12-21T08:00:00.000Z', 'HOUR')).toEqual({
      from: '2026-12-21T08:00:00.000Z',
      to: '2026-12-21T08:59:59.999Z',
    });
    expect(bucketWindow('2026-12-21T00:00:00.000Z', 'DAY').to).toBe('2026-12-21T23:59:59.999Z');
  });
});

describe('Errors screen links and bulk results', () => {
  const mappingError = (details: unknown, mappingVersion: unknown = null) => ({
    error: { code: 'MAPPING_ERROR', details },
    mappingVersion: mappingVersion as { version: number; mapping: { id: string } } | null,
  });
  const v3 = { version: 3, mapping: { id: 'm1' } };

  it('CR-020 Q-139 a MAPPING_ERROR with mapping version 3 of m1 at line 12 opens that version at the line', () => {
    expect(
      mappingHref('acme', mappingError({ mappingId: 'm1', versionId: 'mv3', line: 12 }, v3)),
    ).toBe('/t/acme/config/mappings/m1?version=3&line=12');
  });

  it('CR-020 Q-139 without a mapping version the link falls back to details.mappingId', () => {
    expect(mappingHref('acme', mappingError({ mappingId: 'm1', line: 12 }))).toBe(
      '/t/acme/config/mappings/m1?line=12',
    );
    expect(
      mappingHref('acme', {
        error: { code: 'MAPPING_TIMEOUT', details: { mappingId: 'm1' } },
        mappingVersion: null,
      }),
    ).toBe('/t/acme/config/mappings/m1');
  });

  it('CR-020 Q-139 the mapping version wins over details and line is optional', () => {
    const other = { version: 4, mapping: { id: 'm 2' } };
    expect(mappingHref('acme', mappingError({ mappingId: 'm1' }, other))).toBe(
      '/t/acme/config/mappings/m%202?version=4',
    );
    expect(mappingHref('acme', mappingError(null, v3))).toBe(
      '/t/acme/config/mappings/m1?version=3',
    );
    expect(mappingHref('acme', mappingError({ line: 3, column: 2 }, v3))).toBe(
      '/t/acme/config/mappings/m1?version=3&line=3',
    );
  });

  it('CR-020 Q-139 no link without a mapping, or for errors outside MAPPING_*', () => {
    expect(mappingHref('acme', mappingError({ line: 3 }))).toBeUndefined();
    expect(mappingHref('acme', mappingError({ mappingId: '', line: 3 }))).toBeUndefined();
    expect(
      mappingHref('acme', {
        error: { code: 'PARSE_SYNTAX', details: { mappingId: 'm1' } },
        mappingVersion: v3,
      }),
    ).toBeUndefined();
    expect(mappingHref('acme', { error: null, mappingVersion: v3 })).toBeUndefined();
  });

  it('section 14 per-id UserErrors are matched to their rows', () => {
    const map = errorsById(
      ['a', 'b', 'c'],
      [
        { field: ['ids', 'b'], message: 'not retryable' },
        { field: ['ids.2'], message: 'gone' },
        { field: ['ids', 'c'], message: 'twice' },
        { field: null, message: 'general' },
      ],
    );
    expect(map.get('b')).toBe('not retryable');
    expect(map.get('c')).toBe('gone; twice');
    expect(map.get('')).toBe('general');
    expect(map.has('a')).toBe(false);
  });
});

describe('command palette items', () => {
  const node = (id: string, extra: Record<string, string | null>) => ({
    node: {
      id,
      kind: 'FILE' as const,
      direction: 'IN' as const,
      businessRef: null,
      controlRef: null,
      filename: null,
      ...extra,
    },
  });

  it('REQ-WEB-010 artifacts from the three searches are deduplicated and open the trace', () => {
    const items = artifactItems('acme', {
      byRef: { edges: [node('a1', { businessRef: 'PO-1', controlRef: '17' })] },
      byControl: { edges: [node('a1', { businessRef: 'PO-1' }), node('a2', {})] },
      byFile: { edges: [node('a3', { filename: 'x.edi' })] },
    });
    expect(items.map((i) => [i.label, i.href])).toEqual([
      ['PO-1 · 17', '/t/acme/trace/a1'],
      ['a2', '/t/acme/trace/a2'],
      ['x.edi', '/t/acme/trace/a3'],
    ]);
  });

  const coded = (id: string, code: string, name: string) => ({ id, code, name });
  const data = {
    channels: [coded('c1', 'SFTP-IN', 'Globex SFTP inbox')],
    routes: [coded('r1', 'GLOBEX-ORDERS', 'Globex orders')],
    translationRules: [{ id: 't1', fromEditype: 'EDIFACT' as const, fromMessageType: 'ORDERS' }],
    grammars: [{ id: 'g1', editype: 'EDIFACT' as const, messageType: 'ORDERS', title: null }],
    mappings: [coded('m1', 'ORDERS-850', 'ORDERS to 850')],
    codeLists: [coded('l/1', 'UOM', 'Units of measure')],
  };
  const hrefOf = (text: string, group: string) =>
    configItems('acme', data, text).find((i) => i.group === group)?.href;

  it('REQ-WEB-010 Q-140 palette opens a partner at its item path', () => {
    const items = partnerItems('acme', {
      partners: { edges: [{ node: coded('p1', 'GLOBEX', 'Globex Buyer') }] },
    });
    expect(items).toEqual([
      {
        key: 'partner:p1',
        group: 'Partners',
        label: 'GLOBEX · Globex Buyer',
        href: '/t/acme/config/partners/p1',
      },
    ]);
  });

  it('WP-856 AC6 REQ-WEB-010 palette offers Documents for each partner, filtered to it', () => {
    const items = partnerDocumentItems('acme', {
      partners: { edges: [{ node: coded('p/1', 'GLOBEX', 'Globex Buyer') }] },
    });
    expect(items).toEqual([
      {
        key: 'partner-documents:p/1',
        group: 'Partner documents',
        label: 'Documents for GLOBEX',
        hint: 'Globex Buyer',
        href: '/t/acme/documents?partnerId=p%2F1&range=30d',
      },
    ]);
  });

  it('REQ-WEB-010 Q-140 palette opens a channel at its item path', () => {
    expect(hrefOf('sftp', 'Channels')).toBe('/t/acme/config/channels/c1');
  });

  it('REQ-WEB-010 Q-140 palette opens a route at its item path', () => {
    expect(hrefOf('globex-orders', 'Routes')).toBe('/t/acme/config/routes/r1');
  });

  it('REQ-WEB-010 Q-140 palette opens a translation rule at its item path', () => {
    expect(hrefOf('edifact orders', 'Translation rules')).toBe('/t/acme/config/translations/t1');
  });

  it('REQ-WEB-010 Q-140 palette opens a code list at its item path, id encoded', () => {
    expect(hrefOf('uom', 'Code lists')).toBe('/t/acme/config/code-lists/l%2F1');
  });

  it('REQ-WEB-010 Q-140 palette opens a grammar at its item path', () => {
    expect(hrefOf('orders', 'Grammars')).toBe('/t/acme/config/grammars/g1');
  });

  it('REQ-WEB-010 Q-140 palette opens a mapping at its item path', () => {
    expect(hrefOf('orders-850', 'Mappings')).toBe('/t/acme/config/mappings/m1');
  });

  it('REQ-WEB-010 config items match by code or name, at item paths', () => {
    expect(configItems('acme', data, 'globex').map((i) => i.href)).toEqual([
      '/t/acme/config/channels/c1',
      '/t/acme/config/routes/r1',
    ]);
    expect(configItems('acme', data, 'orders').map((i) => i.href)).toEqual([
      '/t/acme/config/routes/r1',
      '/t/acme/config/translations/t1',
      '/t/acme/config/grammars/g1',
      '/t/acme/config/mappings/m1',
    ]);
    expect(configItems('acme', data, 'uom')[0]?.label).toBe('UOM · Units of measure');
    expect(configItems('acme', data, '  ')).toEqual([]);
  });
});
