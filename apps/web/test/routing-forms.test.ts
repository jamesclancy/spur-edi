import { describe, expect, it, vi } from 'vitest';
import type { RoutingOptionsQuery } from '../src/gql/graphql';
import {
  mergePolicyText,
  type RouteRow,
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
  partners: {
    edges: [
      {
        node: {
          id: 'p1',
          code: 'GLOBEX',
          name: 'Globex',
          groups: [{ id: 'g2', code: 'RETAIL', name: 'Retail' }],
          envelopeProfiles: [{ id: 'e1', editype: 'EDIFACT' }],
        },
      },
      {
        node: {
          id: 'p2',
          code: 'INITECH',
          name: 'Initech',
          groups: [
            { id: 'g2', code: 'RETAIL', name: 'Retail' },
            { id: 'g1', code: 'ALPHA', name: 'Alpha' },
          ],
          envelopeProfiles: [],
        },
      },
    ],
  },
  mappings: [{ id: 'm1', code: 'ORDERS-850', versions: [{ id: 'v1', version: 1 }] }],
};

describe('routing form choices (WP-515)', () => {
  it('REQ-WEB-009 channels split by direction, groups come from members once, sorted by code', () => {
    const c = routingChoices(options);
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

  it('REQ-WEB-009 the server loader turns the RoutingOptions query into choices', async () => {
    serverQuery.mockResolvedValueOnce(options);
    const { loadRoutingChoices } = await import('../src/server/routing-options');
    const c = await loadRoutingChoices('acme');
    expect(serverQuery).toHaveBeenCalledWith(expect.anything(), undefined, { tenant: 'acme' });
    expect(c.partners.map((p) => p.label)).toEqual(['GLOBEX', 'INITECH']);
  });

  it('REQ-API-004 unknown codes and empty values become nulls and defaults', () => {
    const c = routingChoices(options);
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
