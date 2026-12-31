// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartnerGoLiveQuery } from '../src/gql/graphql';

// WP-829 (REQ-WEB-013, Q-968): the read-only go-live checklist on a partner page, computed from
// existing queries (mocked here). One test per acceptance criterion, plus the SPEC-Q readings.

const state = vi.hoisted(() => ({
  scope: null as { partners: { id: string }[] } | null,
  role: 'VIEWER' as string,
}));
vi.mock('../src/app/t/[tenant]/membership', () => ({
  membershipFor: async () => ({
    me: { user: { id: 'u1', email: 'x@y.z', name: null }, memberships: [] },
    membership: {
      role: state.role,
      scope: state.scope,
      tenant: { slug: 'acme', name: 'Acme', mfaRequired: false },
    },
  }),
}));
const serverQuery = vi.hoisted(() => vi.fn());
vi.mock('../src/server/graphql', () => ({ serverQuery }));
vi.mock('../src/server/partner-groups', () => ({ loadPartnerGroups: async () => [] }));
vi.mock('../src/server/clock', () => ({
  systemClock: { now: () => new Date('2026-12-30T12:00:00.000Z') },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/t/acme/config/partners/p1',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('../src/components/client-graphql', () => ({ clientQuery: vi.fn() }));

const { goLiveChecklist, goLiveVariables } = await import('../src/lib/go-live');
const { GoLiveChecklist } = await import('../src/components/config/go-live-checklist');
const { TenantProviders } = await import('../src/components/providers');
const PartnerPage = (await import('../src/app/t/[tenant]/config/partners/[id]/page')).default;

/** Props for a viewer (a JSX `role` literal reads as an ARIA role to the linter). */
const asViewer = { role: 'VIEWER' as const };
const NOW = new Date('2026-12-30T12:00:00.000Z');
const P = 'p1';
const hit = { edges: [{ node: { id: 'a1' } }] };
const none = { edges: [] };
const channel = (id: string, lastSuccessAt: string | null = '2026-12-29T08:00:00.000Z') => ({
  id,
  code: id.toUpperCase(),
  name: `Channel ${id}`,
  active: true,
  archivedAt: null as string | null,
  lastSuccessAt,
});

type Data = PartnerGoLiveQuery;
type Route = Data['routes'][number];

/** A route receiving from the partner on c-in and sending to it on c-out. */
const route = (over: Partial<Route> = {}): Route => ({
  id: 'r1',
  code: 'P1-ORDERS',
  active: true,
  inbound: [{ channel: channel('c-in'), fixedFromPartner: { id: P } }],
  outbound: [
    { channel: channel('c-out'), toPartner: { id: P }, toGroup: null, testIndicator: false },
  ],
  ...over,
});

/** AC1: everything a ready partner has. */
const ready = (over: Partial<Data> = {}): Data => ({
  routes: [route()],
  translationRules: [{ id: 't1', fromPartner: { id: P }, fromGroup: null }],
  inboundOk: hit,
  inboundAny: hit,
  outboundSent: hit,
  ...over,
});

const check = (data: Data, groups: { id: string }[] = []) =>
  goLiveChecklist({ tenant: 'acme', partner: { id: P, groups }, data, now: NOW });
const item = (data: Data, key: string, groups: { id: string }[] = []) => {
  const found = check(data, groups).find((i) => i.key === key);
  if (!found) throw new Error(`no item ${key}`);
  return found;
};

afterEach(cleanup);

describe('WP-829 go-live checklist items (REQ-WEB-013)', () => {
  it('WP-829 AC1 REQ-WEB-013 a ready partner shows all four items done', () => {
    const items = check(ready());
    expect(items.map((i) => i.key)).toEqual([
      'channels',
      'inboundTranslated',
      'testExchanged',
      'testIndicatorOff',
    ]);
    expect(items.map((i) => i.state)).toEqual(['done', 'done', 'done', 'done']);
  });

  it('WP-829 AC2 REQ-CH-011 the channels item turns missing without a recent success, linking to the channel', () => {
    const stale = route({
      outbound: [
        {
          channel: channel('c-out', '2026-12-01T00:00:00.000Z'),
          toPartner: { id: P },
          toGroup: null,
          testIndicator: false,
        },
      ],
    });
    const got = item(ready({ routes: [stale] }), 'channels');
    expect(got.state).toBe('missing');
    expect(got.href).toBe('/t/acme/config/channels/c-out');
    expect(got.channels?.map((c) => [c.code, c.recent])).toEqual([
      ['C-IN', true],
      ['C-OUT', false],
    ]);
    const never = route({ inbound: [{ channel: channel('c-in', null), fixedFromPartner: null }] });
    expect(item(ready({ routes: [never] }), 'channels').href).toBe('/t/acme/config/channels/c-in');
  });

  it('WP-829 AC2 the channels item is missing when no route serves the partner, linking to routes', () => {
    const got = item(ready({ routes: [route({ inbound: [], outbound: [] })] }), 'channels');
    expect(got.state).toBe('missing');
    expect(got.href).toBe('/t/acme/config/routes');
  });

  it('WP-829 AC2 the inbound item turns missing without a translated test document, linking to its fix', () => {
    const failed = item(ready({ inboundOk: none }), 'inboundTranslated');
    expect(failed.state).toBe('missing');
    expect(failed.href).toBe('/t/acme/errors?partnerId=p1&test=true&range=400d');
    const never = item(ready({ inboundOk: none, inboundAny: none }), 'inboundTranslated');
    expect(never.state).toBe('missing');
    expect(never.href).toBe('/t/acme/config/translations/t1');
    const noRule = item(
      ready({ inboundOk: none, inboundAny: none, translationRules: [] }),
      'inboundTranslated',
    );
    expect(noRule.href).toBe('/t/acme/config/translations');
  });

  it('WP-829 AC2 the exchanged item turns missing when a direction has no test document, linking to its route', () => {
    const got = item(ready({ outboundSent: none }), 'testExchanged');
    expect(got.state).toBe('missing');
    expect(got.detail).toContain('outbound');
    expect(got.href).toBe('/t/acme/config/routes/r1');
    const inbound = item(ready({ inboundAny: none }), 'testExchanged');
    expect(inbound.state).toBe('missing');
    expect(inbound.detail).toContain('inbound');
    expect(item(ready(), 'testExchanged').href).toBe(
      '/t/acme/documents?partnerId=p1&test=true&range=400d',
    );
    const unused = item(ready({ routes: [] }), 'testExchanged');
    expect([unused.state, unused.href]).toEqual(['missing', '/t/acme/config/routes']);
  });

  it('WP-829 AC2 the test indicator item turns missing while an outbound leg sends with it, linking to the route', () => {
    const flagged = route({
      id: 'r2',
      code: 'P1-INVOIC',
      outbound: [
        { channel: channel('c-out'), toPartner: { id: P }, toGroup: null, testIndicator: true },
      ],
    });
    const got = item(ready({ routes: [route(), flagged] }), 'testIndicatorOff');
    expect(got.state).toBe('missing');
    expect(got.href).toBe('/t/acme/config/routes/r2');
  });

  it('WP-829 AC3 a partner with only inbound routes shows the outbound items as not applicable', () => {
    const data = ready({ routes: [route({ outbound: [] })], outboundSent: none });
    expect(item(data, 'testIndicatorOff').state).toBe('notApplicable');
    const exchanged = item(data, 'testExchanged');
    expect(exchanged.state).toBe('done');
    expect(exchanged.detail).toContain('inbound');
    expect(exchanged.detail).not.toContain('outbound');
  });

  it('WP-829 AC3 a partner with only outbound routes shows the inbound item as not applicable', () => {
    const data = ready({ routes: [route({ inbound: [] })], inboundOk: none, inboundAny: none });
    expect(item(data, 'inboundTranslated').state).toBe('notApplicable');
    expect(item(data, 'testExchanged').state).toBe('done');
  });

  it('WP-829 SPEC-Q-1090 inactive routes and channels, other partners and other senders do not count', () => {
    const other = route({
      id: 'r9',
      inbound: [{ channel: channel('c-other'), fixedFromPartner: { id: 'p2' } }],
      outbound: [
        { channel: channel('c-x'), toPartner: { id: 'p2' }, toGroup: null, testIndicator: true },
      ],
    });
    const inactive = route({ id: 'r8', active: false });
    const data = ready({ routes: [other, inactive] });
    expect(item(data, 'channels').state).toBe('missing');
    expect(item(data, 'testIndicatorOff').state).toBe('notApplicable');
    const idle = route({
      inbound: [{ channel: { ...channel('c-in'), active: false }, fixedFromPartner: { id: P } }],
      outbound: [],
    });
    expect(item(ready({ routes: [idle] }), 'channels').channels).toBeUndefined();
    const archived = route({
      inbound: [
        {
          channel: { ...channel('c-in'), archivedAt: '2026-12-29T00:00:00.000Z' },
          fixedFromPartner: { id: P },
        },
      ],
      outbound: [],
    });
    expect(item(ready({ routes: [archived] }), 'channels').state).toBe('missing');
  });

  // An outbound leg whose channel is archived or inactive cannot send, so the partner's routes do
  // not use the outbound direction: no item may demand it (AC3, SPEC-Q-1090).
  const deadOutbound = (dead: { active?: boolean; archivedAt?: string }) =>
    ready({
      routes: [
        route({
          outbound: [
            {
              channel: { ...channel('c-out'), ...dead },
              toPartner: { id: P },
              toGroup: null,
              testIndicator: true,
            },
          ],
        }),
      ],
      outboundSent: none,
    });

  it.each([
    ['archived', { archivedAt: '2026-12-29T00:00:00.000Z' }],
    ['inactive', { active: false }],
  ])(
    'WP-829 AC3 SPEC-Q-1090 an outbound leg on an %s channel makes the outbound items not applicable',
    (_name, dead) => {
      const data = deadOutbound(dead);
      const indicator = item(data, 'testIndicatorOff');
      expect(indicator.state).toBe('notApplicable');
      const exchanged = item(data, 'testExchanged');
      expect(exchanged.state).toBe('done');
      expect(exchanged.detail).toContain('inbound');
      expect(exchanged.detail).not.toContain('outbound');
      expect(item(data, 'channels').channels?.map((c) => c.code)).toEqual(['C-IN']);
      expect(item(data, 'inboundTranslated').state).toBe('done');
    },
  );

  it.each([
    ['archived', { archivedAt: '2026-12-29T00:00:00.000Z' }],
    ['inactive', { active: false }],
  ])(
    'WP-829 AC3 SPEC-Q-1090 an inbound leg on an %s channel makes the inbound item not applicable',
    (_name, dead) => {
      const data = ready({
        routes: [
          route({
            inbound: [{ channel: { ...channel('c-in'), ...dead }, fixedFromPartner: { id: P } }],
          }),
        ],
        inboundOk: none,
        inboundAny: none,
      });
      expect(item(data, 'inboundTranslated').state).toBe('notApplicable');
      const exchanged = item(data, 'testExchanged');
      expect(exchanged.state).toBe('done');
      expect(exchanged.detail).not.toContain('inbound');
    },
  );

  it("WP-829 SPEC-Q-1090 a leg to one of the partner's groups and a leg for every partner count", () => {
    const viaGroup = route({
      inbound: [{ channel: channel('c-in'), fixedFromPartner: null }],
      outbound: [
        { channel: channel('c-out'), toPartner: null, toGroup: { id: 'g1' }, testIndicator: true },
        { channel: channel('c-all'), toPartner: null, toGroup: null, testIndicator: false },
      ],
    });
    const data = ready({ routes: [viaGroup] });
    expect(item(data, 'testIndicatorOff', [{ id: 'g1' }]).state).toBe('missing');
    expect(item(data, 'channels', [{ id: 'g1' }]).channels?.map((c) => c.code)).toEqual([
      'C-IN',
      'C-OUT',
      'C-ALL',
    ]);
    // Without the group the route names the partner nowhere, so it is not the partner's.
    expect(item(data, 'testIndicatorOff').state).toBe('notApplicable');
  });

  it.each([
    ['archived', { archivedAt: '2026-12-29T00:00:00.000Z' }],
    ['inactive', { active: false }],
  ])(
    "WP-829 SPEC-Q-1090 a route whose only leg naming the partner is on an %s channel is not the partner's",
    (_name, dead) => {
      const data = ready({
        routes: [
          route({
            // A live auto-detect inbound leg names no partner, so it alone does not make the route
            // the partner's.
            inbound: [{ channel: channel('c-in'), fixedFromPartner: null }],
            outbound: [
              {
                channel: { ...channel('c-out'), ...dead },
                toPartner: { id: P },
                toGroup: null,
                testIndicator: true,
              },
            ],
          }),
        ],
      });
      const channels = item(data, 'channels');
      expect(channels.state).toBe('missing');
      expect(channels.channels).toBeUndefined();
      expect(item(data, 'inboundTranslated').state).toBe('notApplicable');
      const exchanged = item(data, 'testExchanged');
      expect(exchanged.state).toBe('missing');
      expect(exchanged.detail).toBe('No active route serves this partner yet.');
      expect(item(data, 'testIndicatorOff').state).toBe('notApplicable');
    },
  );

  it('WP-829 SPEC-Q-1091 a last success exactly 7 days old is recent; 1 ms older is not', () => {
    const at = (iso: string) =>
      item(
        ready({
          routes: [
            route({
              inbound: [],
              outbound: [
                {
                  channel: channel('c-out', iso),
                  toPartner: { id: P },
                  toGroup: null,
                  testIndicator: false,
                },
              ],
            }),
          ],
        }),
        'channels',
      ).state;
    expect(at(new Date(NOW.getTime() - 7 * 86_400_000).toISOString())).toBe('done');
    expect(at(new Date(NOW.getTime() - 7 * 86_400_000 - 1).toISOString())).toBe('missing');
  });

  it('WP-829 SPEC-Q-1091 test documents are searched over 400 days with the partner and test filters', () => {
    const v = goLiveVariables(P, NOW);
    expect(v.inboundOk).toMatchObject({
      partnerId: P,
      test: true,
      kind: 'DOCUMENT',
      direction: 'IN',
      status: ['OK'],
      from: '2025-11-25T12:00:00.000Z',
      to: NOW.toISOString(),
    });
    expect(v.inboundAny).not.toHaveProperty('status');
    expect(v.outboundSent).toMatchObject({ direction: 'OUT', stage: ['SENT'], status: ['OK'] });
  });
});

const view = (node: ReactNode, role = 'VIEWER') =>
  render(
    <TenantProviders tenant="acme" role={role as 'VIEWER'}>
      {node}
    </TenantProviders>,
  );

describe('WP-829 checklist panel', () => {
  it('WP-829 AC2 AC4 the panel shows each item with its state as text and a link to the screen', () => {
    const items = check(ready({ outboundSent: none }));
    view(<GoLiveChecklist checklist={items} />);
    const panel = screen.getByRole('region', { name: 'Go-live checklist' });
    const rows = within(panel)
      .getAllByRole('listitem')
      .filter((li) => li.dataset.item);
    expect(rows.map((r) => [r.dataset.item, r.dataset.state])).toEqual([
      ['channels', 'done'],
      ['inboundTranslated', 'done'],
      ['testExchanged', 'missing'],
      ['testIndicatorOff', 'done'],
    ]);
    const exchanged = rows[2] as HTMLElement;
    expect(within(exchanged).getByText('Missing')).toBeTruthy();
    expect(
      within(exchanged).getByRole('link', { name: 'Open route P1-ORDERS' }).getAttribute('href'),
    ).toBe('/t/acme/config/routes/r1');
    expect(within(panel).getByRole('link', { name: 'C-IN' }).getAttribute('href')).toBe(
      '/t/acme/config/channels/c-in',
    );
  });

  it('WP-829 AC3 the panel shows not applicable as text', () => {
    view(<GoLiveChecklist checklist={check(ready({ routes: [route({ outbound: [] })] }))} />);
    expect(screen.getByText('Not applicable')).toBeTruthy();
  });

  it('WP-829 AC4 the panel is read-only for every role: links only, no buttons or inputs', () => {
    for (const role of ['VIEWER', 'OPERATOR', 'DEVELOPER', 'ADMIN']) {
      const { container } = view(<GoLiveChecklist checklist={check(ready())} />, role);
      expect(container.querySelectorAll('button, input, select, textarea, form')).toHaveLength(0);
      expect(container.querySelectorAll('a').length).toBeGreaterThanOrEqual(4);
      cleanup();
    }
  });

  it('WP-829 AC4 the panel says so when the checklist could not be loaded', () => {
    view(<GoLiveChecklist checklist="unavailable" />);
    const panel = screen.getByRole('region', { name: 'Go-live checklist' });
    expect(within(panel).getByText(/could not be loaded/)).toBeTruthy();
  });

  it('WP-829 AC4 REQ-WEB-007 axe finds no violation in the panel', async () => {
    const { container } = view(
      <main>
        <GoLiveChecklist checklist={check(ready({ inboundOk: none, routes: [route()] }))} />
      </main>,
    );
    const result = await axe.run(container, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      // happy-dom has no layout, so contrast is checked by the Playwright axe run.
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });
});

const partner = {
  id: P,
  code: 'P1',
  name: 'Partner one',
  isSelf: false,
  active: true,
  ackSlaMinutes: null,
  attributes: {},
  identifiers: [],
  groups: [{ id: 'g1', code: 'RETAIL', name: 'Retail' }],
  envelopeProfiles: [],
};

const openPage = async () =>
  render(
    <TenantProviders tenant="acme" {...asViewer}>
      {await PartnerPage({ params: Promise.resolve({ tenant: 'acme', id: P }) })}
    </TenantProviders>,
  );

describe('WP-829 partner page', () => {
  beforeEach(() => {
    state.scope = null;
    serverQuery.mockReset();
    serverQuery.mockImplementation(async (doc: unknown) => {
      const text = String(doc);
      if (text.includes('query PartnerGoLive(')) return ready();
      return { partner };
    });
  });

  it('WP-829 AC1 AC4 a viewer sees the checklist, computed from the partner, its groups and now', async () => {
    await openPage();
    const call = serverQuery.mock.calls.find(([doc]) => String(doc).includes('PartnerGoLive('));
    expect(call?.[1]).toEqual(goLiveVariables(P, NOW));
    expect(call?.[2]).toEqual({ tenant: 'acme' });
    const panel = screen.getByRole('region', { name: 'Go-live checklist' });
    expect(within(panel).getAllByText('Done')).toHaveLength(4);
  });

  it('WP-829 SPEC-Q-1089 a partner-scoped member gets no checklist and the page asks for none', async () => {
    state.scope = { partners: [{ id: P }] };
    await openPage();
    expect(serverQuery.mock.calls.some(([doc]) => String(doc).includes('PartnerGoLive('))).toBe(
      false,
    );
    expect(screen.queryByRole('region', { name: 'Go-live checklist' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Partner P1' })).toBeTruthy();
  });

  it('WP-829 AC4 a failed checklist query leaves the partner page usable', async () => {
    serverQuery.mockImplementation(async (doc: unknown) => {
      if (String(doc).includes('query PartnerGoLive(')) throw new Error('boom');
      return { partner };
    });
    await openPage();
    expect(screen.getByRole('heading', { name: 'Partner P1' })).toBeTruthy();
    expect(screen.getByText(/could not be loaded/)).toBeTruthy();
  });
});
