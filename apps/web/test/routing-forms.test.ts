import { fromFormValue, toFormValue } from '@spur/ui';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoutingOptionsQuery, RoutingPartnersQuery } from '../src/gql/graphql';
import {
  EDITYPE_LABELS,
  EDITYPES,
  editypeLabel,
  INBOUND_EDITYPES,
  mergePolicyText,
  type RouteRow,
  type RoutingPartner,
  routeFormSchema,
  routeInput,
  routeSchedule,
  routingChoices,
} from '../src/lib/routing-forms';
import { stageUpload } from '../src/lib/uploads';

const serverQuery = vi.fn();
vi.mock('../src/server/graphql', () => ({ serverQuery: (...a: unknown[]) => serverQuery(...a) }));

const options: RoutingOptionsQuery = {
  channels: [
    { id: 'c1', code: 'SFTP-IN', direction: 'IN', scheduleCron: '*/5 * * * *', timezone: 'UTC' },
    { id: 'c2', code: 'HTTP-IN', direction: 'IN', scheduleCron: null, timezone: null },
    { id: 'c3', code: 'AS2-OUT', direction: 'OUT', scheduleCron: null, timezone: null },
  ],
  mappings: [{ id: 'm1', code: 'ORDERS-850', versions: [{ id: 'v1', version: 1 }] }],
};

const retail = { id: 'g2', code: 'RETAIL', name: 'Retail', archivedAt: null };
const partners: RoutingPartner[] = [
  {
    id: 'p1',
    code: 'GLOBEX',
    name: 'Globex',
    groups: [retail],
    envelopeProfiles: [{ id: 'e1', editype: 'EDIFACT' }],
  },
  {
    id: 'p2',
    code: 'INITECH',
    name: 'Initech',
    groups: [retail, { id: 'g1', code: 'ALPHA', name: 'Alpha', archivedAt: null }],
    envelopeProfiles: [],
  },
];

const partnerPage = (
  nodes: RoutingPartner[],
  endCursor: string | null,
  hasNextPage: boolean,
): RoutingPartnersQuery => ({
  partners: { pageInfo: { hasNextPage, endCursor }, edges: nodes.map((node) => ({ node })) },
});

describe('routing form choices (WP-515)', () => {
  beforeEach(() => serverQuery.mockReset());

  it('REQ-WEB-009 channels split by direction, groups come from members once, sorted by code', () => {
    const c = routingChoices(options, partners);
    expect(c.inChannels.map((x) => x.label)).toEqual(['SFTP-IN', 'HTTP-IN']);
    expect(c.outChannels).toEqual([{ id: 'c3', label: 'AS2-OUT' }]);
    expect(c.groups).toEqual([
      { id: 'g1', label: 'ALPHA' },
      { id: 'g2', label: 'RETAIL' },
    ]);
    expect(c.envelopeProfiles).toEqual([{ id: 'e1', label: 'GLOBEX EDIFACT' }]);
    expect(c.mappingVersions).toEqual([{ id: 'v1', label: 'ORDERS-850 v1' }]);
    const legs = routeFormSchema(c).properties?.outbound?.items?.properties;
    expect(legs?.toGroupId?.enum).toEqual(['ALPHA', 'RETAIL']);
  });

  it('REQ-WEB-009 REQ-API-007 the server loader reads options and every page of partners', async () => {
    const umbrella: RoutingPartner = {
      id: 'p3',
      code: 'UMBRELLA',
      name: 'Umbrella',
      groups: [],
      envelopeProfiles: [{ id: 'e3', editype: 'X12' }],
    };
    serverQuery.mockImplementation((_doc: unknown, vars?: { after?: string }) => {
      if (vars === undefined) return Promise.resolve(options);
      return Promise.resolve(
        vars.after === undefined
          ? partnerPage(partners, 'c2', true)
          : partnerPage([umbrella], 'c3', false),
      );
    });
    const { loadRoutingChoices } = await import('../src/server/routing-options');
    const c = await loadRoutingChoices('acme');
    expect(serverQuery).toHaveBeenCalledWith(expect.anything(), undefined, { tenant: 'acme' });
    expect(
      serverQuery.mock.calls.filter((call) => call[1] !== undefined).map((call) => call[1]),
    ).toEqual([{ after: undefined }, { after: 'c2' }]);
    expect(c.partners.map((p) => p.label)).toEqual(['GLOBEX', 'INITECH', 'UMBRELLA']);
    expect(c.envelopeProfiles.map((e) => e.label)).toEqual(['GLOBEX EDIFACT', 'UMBRELLA X12']);
    expect(c.mappings).toEqual([{ id: 'm1', label: 'ORDERS-850' }]);
  });

  it('REQ-API-007 the loader stops when a partner page reports more without a new cursor', async () => {
    serverQuery.mockImplementation((_doc: unknown, vars?: { after?: string }) =>
      Promise.resolve(vars === undefined ? options : partnerPage([], null, true)),
    );
    const { loadRoutingChoices } = await import('../src/server/routing-options');
    await expect(loadRoutingChoices('acme')).resolves.toMatchObject({ partners: [] });
    expect(serverQuery).toHaveBeenCalledTimes(2);
  });

  it('REQ-API-004 unknown codes and empty values become nulls and defaults', () => {
    const c = routingChoices(options, partners);
    const input = routeInput(
      {
        code: 'R',
        name: 'R',
        mode: 'PASSTHROUGH',
        active: false,
        inbound: [{ channelId: 'GONE', unknownPartnerPolicy: 'ERROR', messageType: '' }],
        outbound: [{ channelId: 'AS2-OUT', testIndicator: true }],
      },
      c,
    );
    expect(input).toMatchObject({
      mode: 'PASSTHROUGH',
      active: false,
      settings: {},
      inbound: [{ channelId: '', messageType: null, unknownPartnerPolicy: 'ERROR', seq: 0 }],
      outbound: [{ channelId: 'c3', testIndicator: true, mergePolicy: { kind: 'none' }, seq: 0 }],
    });
  });

  it('WP-306e REQ-WEB-009 a stored merge cap survives the form round trip into routeInput', () => {
    const c = routingChoices(options, partners);
    const schema = routeFormSchema(c);
    const policies = [
      { kind: 'window', windowSeconds: 300, maxDocuments: 100, maxBytes: 1_000_000 },
      { kind: 'per-run', maxDocuments: 100 },
      { kind: 'window', windowSeconds: 60 },
      { kind: 'none' },
    ];
    const stored = {
      code: 'R',
      name: 'Route',
      mode: 'TRANSLATE',
      inbound: [],
      outbound: policies.map((mergePolicy) => ({ channelId: 'AS2-OUT', mergePolicy })),
    };
    const values = fromFormValue(schema, toFormValue(schema, stored)) as Record<string, unknown>;
    expect(routeInput(values, c).outbound.map((l) => l.mergePolicy)).toEqual(policies);
  });

  it('WP-722 AC1 REQ-WEB-009 CR-040 the list text shows the caps a leg sets and nothing else', () => {
    const mb = 1024 * 1024;
    expect(mergePolicyText({ kind: 'per-run', maxDocuments: 1000, maxBytes: 10 * mb })).toBe(
      'per-run, up to 1,000 documents or 10 MB',
    );
    expect(mergePolicyText({ kind: 'window', windowSeconds: 300, maxDocuments: 1 })).toBe(
      'window 300 s, up to 1 document',
    );
    expect(mergePolicyText({ kind: 'per-run', maxBytes: 512 * 1024 })).toBe(
      'per-run, up to 512 KB',
    );
    expect(mergePolicyText({ kind: 'per-run', maxBytes: 1_000_001 })).toBe(
      'per-run, up to 1,000,001 bytes',
    );
    expect(mergePolicyText({ kind: 'per-run', maxBytes: 1 })).toBe('per-run, up to 1 byte');
    // At or above 1 MB but not a whole MB: KB, or bytes, never a rounded MB.
    expect(mergePolicyText({ kind: 'per-run', maxBytes: 1.5 * mb })).toBe(
      'per-run, up to 1,536 KB',
    );
    expect(mergePolicyText({ kind: 'per-run', maxBytes: mb + 1 })).toBe(
      'per-run, up to 1,048,577 bytes',
    );
    expect(mergePolicyText({ kind: 'per-run' })).toBe('per-run');
    expect(mergePolicyText({ kind: 'window', windowSeconds: 60 })).toBe('window 60 s');
    expect(mergePolicyText({ kind: 'none' })).toBe('none');
  });

  it('REQ-WEB-009 merge policy and schedule as list text', () => {
    expect(mergePolicyText({ kind: 'none' })).toBe('none');
    expect(mergePolicyText({ kind: 'per-run' })).toBe('per-run');
    expect(mergePolicyText({ kind: 'window', windowSeconds: 60 })).toBe('window 60 s');
    expect(mergePolicyText(null)).toBe('');
    const route = {
      inbound: [
        { seq: 1, channel: { id: 'c2', code: 'HTTP-IN', scheduleCron: null, timezone: null } },
        {
          seq: 0,
          channel: { id: 'c1', code: 'SFTP-IN', scheduleCron: '0 * * * *', timezone: null },
        },
      ],
    } as unknown as RouteRow;
    expect(routeSchedule(route)).toBe('SFTP-IN: 0 * * * * (UTC); HTTP-IN: on arrival');
  });
});

describe('v1.1 editypes in the route form (WP-701, CR-043)', () => {
  const form = routeFormSchema(routingChoices(options, partners));
  const legEditypes = (side: 'inbound' | 'outbound') =>
    form.properties?.[side]?.items?.properties?.editype?.enum;

  it('WP-701 AC7 CR-043 outbound legs offer every editype, the four v1.1 ones included', () => {
    expect(legEditypes('outbound')).toEqual([...EDITYPES]);
    expect(legEditypes('outbound')).toEqual(
      expect.arrayContaining(['IDOC', 'TRADACOMS', 'XLSX', 'TEMPLATE']),
    );
  });

  it('WP-701 AC7 CR-043 inbound legs offer every editype but template (write only, Q-744)', () => {
    expect(legEditypes('inbound')).toEqual([...INBOUND_EDITYPES]);
    expect(INBOUND_EDITYPES).toEqual(EDITYPES.filter((e) => e !== 'TEMPLATE'));
    expect(INBOUND_EDITYPES).toEqual(expect.arrayContaining(['IDOC', 'TRADACOMS', 'XLSX']));
  });

  it('WP-701 CR-043 the v1.1 editypes have their labels', () => {
    expect([EDITYPE_LABELS.IDOC, EDITYPE_LABELS.TRADACOMS, EDITYPE_LABELS.XLSX]).toEqual([
      'IDoc',
      'TRADACOMS',
      'Excel',
    ]);
    expect(editypeLabel('TEMPLATE')).toBe('Template');
    expect(editypeLabel('EDIFACT')).toBe('EDIFACT');
  });
});

describe('stageUpload (REQ-API-005)', () => {
  it('REQ-API-005 PUTs the file with the presigned headers and returns the upload key', async () => {
    const put = vi.fn(async () => new Response(null, { status: 200 }));
    const createUpload = vi.fn(async () => ({
      uploadKey: 'k1',
      url: 'https://payloads.mock.invalid/k1',
      headers: null,
    }));
    const file = new Blob(['x']);
    await expect(stageUpload({ file, filename: '/tmp/a/b.csv', createUpload, put })).resolves.toBe(
      'k1',
    );
    expect(createUpload).toHaveBeenCalledWith('b.csv');
    expect(put).toHaveBeenCalledWith('https://payloads.mock.invalid/k1', {
      method: 'PUT',
      headers: {},
      body: file,
    });
  });
});
