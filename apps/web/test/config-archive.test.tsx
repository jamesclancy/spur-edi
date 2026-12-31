// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { choices, route } from './routing-fixture';

// WP-823: archive and restore in the console config screens (REQ-WEB-014, REQ-API-012, CR-087).

const nav = vi.hoisted(() => ({
  params: new URLSearchParams(),
  pathname: '/t/acme/config/channels',
  push: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: nav.refresh, push: nav.push }),
  usePathname: () => nav.pathname,
  useSearchParams: () => nav.params,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const calls: { op: string | undefined; variables: unknown }[] = [];
const responses = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../src/components/client-graphql', async () => {
  const { operationName } = await import('../src/lib/graphql');
  return {
    clientQuery: vi.fn(async (doc: { toString(): string }, _t: string, variables: unknown) => {
      const op = operationName(doc);
      calls.push({ op, variables });
      const answer = responses.current[op ?? ''];
      return typeof answer === 'function' ? answer(variables) : answer;
    }),
  };
});

const serverQuery = vi.hoisted(() => vi.fn());
vi.mock('../src/server/graphql', () => ({ serverQuery }));
vi.mock('../src/app/t/[tenant]/membership', () => ({
  membershipFor: async () => ({
    me: { user: { id: 'u1', email: 'x@y.z', name: null }, memberships: [] },
    membership: {
      role: 'DEVELOPER',
      scope: null,
      tenant: { slug: 'acme', name: 'Acme', mfaRequired: false },
    },
  }),
}));

const { TenantProviders } = await import('../src/components/providers');
const { ChannelsScreen, ChannelItem } = await import('../src/components/config/channels-screen');
const { RoutesScreen, RouteItem } = await import('../src/components/config/routes-screen');
const { TranslationsScreen } = await import('../src/components/config/translations-screen');
const { CodeListsScreen, CodeListItem } = await import(
  '../src/components/config/code-lists-screen'
);
const { PartnersScreen, PartnerItem } = await import('../src/components/config/partners-screen');
const { GrammarList } = await import('../src/components/grammars/grammar-list');
const { MappingList } = await import('../src/components/mappings/mapping-list');
const archive = await import('../src/lib/archive');
const { routingChoices } = await import('../src/lib/routing-forms');
const { RoutingOptionsQuery, RoutingPartnersQuery } = await import('../src/lib/routing-documents');
const { ConfigMemberPickerQuery } = await import('../src/lib/config-documents');
const { MappingGrammarsQuery } = await import('../src/lib/mappings/documents');
const { PaletteConfigQuery, PalettePartnersQuery } = await import('../src/lib/monitoring-queries');
const { bundleActionLabel } = await import('../src/lib/admin');

type ChannelRow = import('../src/components/config/channels-screen').ChannelRow;
type PartnerRow = import('../src/components/config/partners-screen').PartnerRow;

const ARCHIVED_AT = '2026-12-29T10:00:00Z';

const channel: ChannelRow = {
  id: 'c1',
  code: 'GLOBEX-SFTP',
  name: 'Globex SFTP',
  direction: 'IN',
  type: 'sftp',
  settings: { host: 'sftp.globex.test' },
  hasSecret: false,
  scheduleCron: null,
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
  archivedAt: null,
  lastSuccessAt: null,
};

const partner: PartnerRow = {
  id: 'p1',
  code: 'GLOBEX',
  name: 'Globex',
  isSelf: false,
  active: false,
  archivedAt: ARCHIVED_AT,
  ackSlaMinutes: null,
  attributes: {},
  identifiers: [],
  groups: [],
  envelopeProfiles: [],
};

function wrap(role: Role, ui: ReactElement) {
  return render(
    <TenantProviders tenant="acme" role={role}>
      {ui}
    </TenantProviders>,
  );
}

beforeEach(() => {
  calls.length = 0;
  nav.params = new URLSearchParams();
  nav.pathname = '/t/acme/config/channels';
  nav.push.mockClear();
  nav.refresh.mockClear();
  serverQuery.mockReset();
  responses.current = {
    ConfigUsages: { usages: [] },
    ArchiveConfigItem: ({ kind, id }: { kind: string; id: string }) => ({
      archiveConfigItem: { kind, id, archivedAt: ARCHIVED_AT, errors: [], usages: [] },
    }),
    RestoreConfigItem: ({ kind, id }: { kind: string; id: string }) => ({
      restoreConfigItem: { kind, id, archivedAt: null, errors: [] },
    }),
  };
});
afterEach(cleanup);

const channels = (role: Role, rows: ChannelRow[] = [channel]) =>
  wrap(role, <ChannelsScreen channels={rows} egressAddresses={[]} schemas={[]} />);

describe('REQ-WEB-014 archive with the where-used list (AC1)', () => {
  it('REQ-WEB-014 WP-823 AC1 archiving a channel used by a route lists the route and cannot be confirmed', async () => {
    responses.current.ConfigUsages = {
      usages: [
        { kind: 'ROUTE', id: 'r-1', code: 'GLOBEX-ORDERS', name: 'Globex orders', archived: false },
        { kind: 'ROUTE', id: 'r-2', code: 'OLD', name: 'Old route', archived: true },
      ],
    };
    channels('DEVELOPER');
    await userEvent.click(screen.getByRole('button', { name: 'Archive GLOBEX-SFTP' }));
    const dialog = await screen.findByRole('dialog');
    const link = await within(dialog).findByRole('link', {
      name: 'Route GLOBEX-ORDERS · Globex orders',
    });
    expect(link.getAttribute('href')).toBe('/t/acme/config/routes/r-1');
    expect(
      within(dialog)
        .getByText(/Old route/)
        .closest('li')?.textContent,
    ).toContain('(archived)');
    expect(within(dialog).getByRole('alert').textContent).toMatch(/active item refers/);
    expect(within(dialog).getByRole('button', { name: 'Archive GLOBEX-SFTP' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(calls.find((c) => c.op === 'ConfigUsages')?.variables).toEqual({
      kind: 'CHANNEL',
      id: 'c1',
    });
    expect(calls.some((c) => c.op === 'ArchiveConfigItem')).toBe(false);
  });

  it('REQ-WEB-014 WP-823 AC1 archiving an unused channel archives it and refreshes the list', async () => {
    channels('ADMIN');
    await userEvent.click(screen.getByRole('button', { name: 'Archive GLOBEX-SFTP' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Nothing refers to it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archive GLOBEX-SFTP' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(calls.find((c) => c.op === 'ArchiveConfigItem')?.variables).toEqual({
      kind: 'CHANNEL',
      id: 'c1',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('REQ-WEB-014 WP-823 AC1 an IN_USE refusal from the API shows its usages and keeps the dialog', async () => {
    responses.current.ArchiveConfigItem = {
      archiveConfigItem: {
        kind: 'CHANNEL',
        id: 'c1',
        archivedAt: null,
        errors: [{ field: null, code: 'IN_USE', message: 'The channel is in use.' }],
        usages: [{ kind: 'ENVELOPE_PROFILE', id: 'e-1', code: null, name: null, archived: false }],
      },
    };
    channels('DEVELOPER');
    await userEvent.click(screen.getByRole('button', { name: 'Archive GLOBEX-SFTP' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Nothing refers to it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archive GLOBEX-SFTP' }));
    expect(await within(dialog).findByText('Envelope profile e-1')).toBeTruthy();
    expect(within(dialog).getByText('The channel is in use.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Archive GLOBEX-SFTP' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('REQ-WEB-014 WP-823 AC1 the channels page leaves archived channels out unless the URL asks', async () => {
    const { default: ChannelsPage } = await import('../src/app/t/[tenant]/config/channels/page');
    serverQuery.mockResolvedValue({ channels: [channel], egressAddresses: [] });
    const props = (query: Record<string, string>) => ({
      params: Promise.resolve({ tenant: 'acme' }),
      searchParams: Promise.resolve(query),
    });
    await ChannelsPage(props({}));
    expect(serverQuery.mock.calls[0]?.[1]).toEqual({ direction: null, includeArchived: false });
    await ChannelsPage(props({ archived: '1' }));
    expect(serverQuery.mock.calls[1]?.[1]).toEqual({ direction: null, includeArchived: true });
  });
});

describe('REQ-WEB-014 Show archived, badge and Restore (AC2)', () => {
  it('REQ-WEB-014 REQ-WEB-005 WP-823 AC2 Show archived is a URL search parameter', async () => {
    nav.params = new URLSearchParams('direction=IN&after=abc');
    channels('VIEWER');
    const toggle = screen.getByRole('checkbox', { name: 'Show archived' });
    expect(toggle).toHaveProperty('checked', false);
    await userEvent.click(toggle);
    expect(nav.push).toHaveBeenCalledWith('/t/acme/config/channels?direction=IN&archived=1');
    cleanup();
    nav.params = new URLSearchParams('archived=1');
    channels('VIEWER');
    const on = screen.getByRole('checkbox', { name: 'Show archived' });
    expect(on).toHaveProperty('checked', true);
    await userEvent.click(on);
    expect(nav.push).toHaveBeenLastCalledWith('/t/acme/config/channels');
  });

  it('REQ-WEB-014 WP-823 AC2 an archived channel shows a badge and a Restore action', async () => {
    channels('DEVELOPER', [{ ...channel, archivedAt: ARCHIVED_AT, active: false }]);
    expect(screen.getByText('Archived')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Archive GLOBEX-SFTP' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Restore GLOBEX-SFTP' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(calls.find((c) => c.op === 'RestoreConfigItem')?.variables).toEqual({
      kind: 'CHANNEL',
      id: 'c1',
    });
  });

  it('REQ-WEB-014 WP-823 AC2 a refused restore says why', async () => {
    responses.current.RestoreConfigItem = {
      restoreConfigItem: {
        kind: 'CHANNEL',
        id: 'c1',
        archivedAt: ARCHIVED_AT,
        errors: [{ field: ['code'], code: 'CONFLICT', message: 'The code is taken.' }],
      },
    };
    channels('DEVELOPER', [{ ...channel, archivedAt: ARCHIVED_AT }]);
    await userEvent.click(screen.getByRole('button', { name: 'Restore GLOBEX-SFTP' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The code is taken.');
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('REQ-WEB-014 WP-823 AC2 the channel item page reads archived channels and offers Restore', async () => {
    const { default: ChannelPage } = await import(
      '../src/app/t/[tenant]/config/channels/[id]/page'
    );
    serverQuery.mockResolvedValue({
      channels: [{ ...channel, archivedAt: ARCHIVED_AT }],
      egressAddresses: [],
    });
    const element = await ChannelPage({ params: Promise.resolve({ tenant: 'acme', id: 'c1' }) });
    expect(serverQuery.mock.calls[0]?.[1]).toEqual({ direction: null, includeArchived: true });
    wrap('DEVELOPER', element as ReactElement);
    expect(screen.getByText('Archived')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore GLOBEX-SFTP' })).toBeTruthy();
  });

  it('REQ-WEB-014 WP-823 AC2 the other list pages pass the filter to the API', async () => {
    const props = { params: Promise.resolve({ tenant: 'acme' }) };
    const archived = { searchParams: Promise.resolve({ archived: '1' }) };
    const routing = {
      channels: [],
      mappings: [],
      partners: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    };
    const answer = (doc: { toString(): string }) => {
      const text = doc.toString();
      if (text.includes('query ConfigRoutes')) return { routes: [] };
      if (text.includes('query ConfigTranslationRules')) return { translationRules: [] };
      if (text.includes('query ConfigCodeLists')) return { codeLists: [] };
      if (text.includes('query ConfigPartnerGroups'))
        return { partnerGroups: { pageInfo: { hasNextPage: false }, edges: [] } };
      if (text.includes('query ConfigPartners'))
        return { partners: { pageInfo: { hasNextPage: false }, edges: [] } };
      return routing;
    };
    serverQuery.mockImplementation(async (doc) => answer(doc));
    const pages = [
      ['ConfigRoutes', await import('../src/app/t/[tenant]/config/routes/page')],
      ['ConfigTranslationRules', await import('../src/app/t/[tenant]/config/translations/page')],
      ['ConfigCodeLists', await import('../src/app/t/[tenant]/config/code-lists/page')],
      ['ConfigPartners', await import('../src/app/t/[tenant]/config/partners/page')],
    ] as const;
    for (const [op, page] of pages) {
      serverQuery.mockClear();
      await page.default({ ...props, ...archived });
      const call = serverQuery.mock.calls.find(([doc]) => String(doc).includes(`query ${op}(`));
      expect(call?.[1], op).toMatchObject({ includeArchived: true });
    }
    const groups = serverQuery.mock.calls.find(([doc]) =>
      String(doc).includes('query ConfigPartnerGroups'),
    );
    expect(groups?.[1]).toMatchObject({ includeArchived: true });
  });

  it('REQ-WEB-014 WP-823 AC2 routes, rules, code lists and partners show the badge and Restore', async () => {
    const archived = { archivedAt: ARCHIVED_AT, active: false };
    wrap('DEVELOPER', <RoutesScreen routes={[{ ...route, ...archived }]} choices={choices} />);
    expect(screen.getByText('Archived')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore GLOBEX-ORDERS' })).toBeTruthy();
    cleanup();
    const rule = {
      id: 't-1',
      fromEditype: 'EDIFACT',
      fromMessageType: 'ORDERS',
      alt: '',
      fromPartner: null,
      fromGroup: null,
      toPartner: null,
      toGroup: null,
      mapping: { id: 'm-1' },
      pinnedVersion: null,
      priority: 1,
      active: true,
      archivedAt: null,
    } as const;
    wrap('DEVELOPER', <TranslationsScreen rules={[rule]} choices={choices} />);
    await userEvent.click(screen.getByRole('button', { name: /^Archive EDIFACT ORDERS/ }));
    await screen.findByText('Nothing refers to it.');
    expect(calls.at(-1)?.variables).toEqual({ kind: 'TRANSLATION_RULE', id: 't-1' });
    cleanup();
    const list = {
      id: 'cl-1',
      code: 'UOM',
      name: 'Units',
      columns: ['x12'],
      updatedAt: ARCHIVED_AT,
      archivedAt: ARCHIVED_AT,
    };
    wrap('DEVELOPER', <CodeListsScreen lists={[list]} />);
    expect(screen.getByText('Archived')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Restore UOM' }));
    await waitFor(() =>
      expect(calls.at(-1)).toEqual({
        op: 'RestoreConfigItem',
        variables: { kind: 'CODE_LIST', id: 'cl-1' },
      }),
    );
    cleanup();
    wrap('DEVELOPER', <CodeListItem list={list} entries={[]} pageInfo={{ hasNextPage: false }} />);
    expect(screen.getByRole('button', { name: 'Restore UOM' })).toBeTruthy();
    cleanup();
    const group = {
      id: 'g1',
      code: 'RETAIL',
      name: 'Retail',
      members: [],
      memberIds: [],
      archivedAt: ARCHIVED_AT,
    };
    wrap(
      'DEVELOPER',
      <PartnersScreen
        partners={[partner]}
        pageInfo={{ hasNextPage: false }}
        groups={[group]}
        partnerSchema={{ type: 'object' }}
        envelopeSchemas={{}}
      />,
    );
    expect(screen.getAllByText('Archived')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Restore GLOBEX' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore group RETAIL' })).toBeTruthy();
    // An archived partner cannot be deleted from the list; restore it first.
    expect(screen.queryByRole('button', { name: 'Delete GLOBEX' })).toBeNull();
  });

  it('REQ-WEB-014 WP-823 AC2 a partner item page lists archived envelope profiles with Restore', async () => {
    const profile = (id: string, editype: string, archivedAt: string | null) => ({
      id,
      editype: editype as 'X12',
      settings: {},
      archivedAt,
    });
    wrap(
      'DEVELOPER',
      <PartnerItem
        partner={{
          ...partner,
          archivedAt: null,
          envelopeProfiles: [profile('e-1', 'X12', null), profile('e-2', 'EDIFACT', ARCHIVED_AT)],
        }}
        groups={[]}
        partnerSchema={{ type: 'object' }}
        envelopeSchemas={{ X12: { type: 'object' }, EDIFACT: { type: 'object' } }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Archive GLOBEX' })).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: /Envelope profiles/ }));
    expect(
      screen.getByRole('button', { name: 'Archive GLOBEX X12 envelope profile' }),
    ).toBeTruthy();
    await userEvent.click(
      screen.getByRole('button', { name: 'Restore GLOBEX EDIFACT envelope profile' }),
    );
    await waitFor(() =>
      expect(calls.at(-1)?.variables).toEqual({ kind: 'ENVELOPE_PROFILE', id: 'e-2' }),
    );
  });

  it('REQ-WEB-014 WP-823 AC2 grammar and mapping lists send the filter and offer Restore', async () => {
    nav.params = new URLSearchParams('archived=1');
    nav.pathname = '/t/acme/config/grammars';
    responses.current.GrammarList = {
      grammars: [
        {
          id: 'gr-1',
          editype: 'EDIFACT',
          messageType: 'ORDERS',
          version: 1,
          status: 'PUBLISHED',
          shared: false,
          title: 'Orders',
          archivedAt: ARCHIVED_AT,
          extends: null,
        },
        {
          id: 'gr-2',
          editype: 'EDIFACT',
          messageType: 'INVOIC',
          version: 1,
          status: 'PUBLISHED',
          shared: true,
          title: 'Invoice pack',
          archivedAt: null,
          extends: null,
        },
      ],
    };
    wrap('DEVELOPER', <GrammarList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restore ORDERS v1' }));
    await waitFor(() =>
      expect(calls.find((c) => c.op === 'RestoreConfigItem')?.variables).toEqual({
        kind: 'GRAMMAR',
        id: 'gr-1',
      }),
    );
    expect(calls.find((c) => c.op === 'GrammarList')?.variables).toMatchObject({
      includeArchived: true,
    });
    // Shared packs are read-only: no archive control.
    expect(screen.queryByRole('button', { name: /Archive INVOIC/ })).toBeNull();
    cleanup();
    nav.pathname = '/t/acme/config/mappings';
    responses.current.MappingList = {
      mappings: [
        {
          id: 'm-1',
          code: 'ORDERS-850',
          name: 'Orders',
          archivedAt: ARCHIVED_AT,
          fromEditype: 'EDIFACT',
          fromMessageType: 'ORDERS',
          toEditype: 'X12',
          toMessageType: '850',
          currentVersion: null,
          draft: null,
        },
      ],
    };
    wrap('DEVELOPER', <MappingList />);
    expect(await screen.findByText('Archived')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restore ORDERS-850' })).toBeTruthy();
    expect(calls.find((c) => c.op === 'MappingList')?.variables).toMatchObject({
      includeArchived: true,
    });
  });
});

describe('REQ-WEB-004 role gating of archive controls (AC3)', () => {
  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`REQ-WEB-004 WP-823 AC3 a ${role} sees no Archive or Restore controls`, () => {
      const nothing = () => {
        expect(screen.queryByRole('button', { name: /^(Archive|Restore)\b/ })).toBeNull();
      };
      channels(role, [channel, { ...channel, id: 'c2', code: 'OLD', archivedAt: ARCHIVED_AT }]);
      nothing();
      cleanup();
      wrap(role, <ChannelItem channel={{ ...channel, archivedAt: ARCHIVED_AT }} schemas={[]} />);
      nothing();
      cleanup();
      wrap(role, <RouteItem route={route} choices={choices} />);
      nothing();
      cleanup();
      wrap(
        role,
        <PartnersScreen
          partners={[partner, { ...partner, id: 'p2', code: 'B', archivedAt: null }]}
          pageInfo={{ hasNextPage: false }}
          groups={[{ id: 'g1', code: 'G', name: 'G', members: [], memberIds: [] }]}
          partnerSchema={{ type: 'object' }}
          envelopeSchemas={{}}
        />,
      );
      nothing();
    });
  }
});

describe('REQ-API-012 pickers and the palette leave archived items out (AC4)', () => {
  it('REQ-API-012 WP-823 AC4 route and rule pickers offer no archived partner group', () => {
    const group = (id: string, archivedAt: string | null) => ({
      id,
      code: id.toUpperCase(),
      name: id,
      archivedAt,
    });
    const picked = routingChoices({ channels: [], mappings: [] }, [
      {
        id: 'p1',
        code: 'P1',
        name: 'P1',
        groups: [group('g1', null), group('g-old', ARCHIVED_AT)],
        envelopeProfiles: [],
      },
    ]);
    expect(picked.groups.map((g) => g.label)).toEqual(['G1']);
  });

  it('REQ-API-012 REQ-WEB-010 WP-823 AC4 picker and palette queries never ask for archived items', () => {
    // The list fields leave archived items out unless `includeArchived` is true (CR-087).
    const docs = {
      RoutingOptionsQuery,
      RoutingPartnersQuery,
      ConfigMemberPickerQuery,
      MappingGrammarsQuery,
      PaletteConfigQuery,
      PalettePartnersQuery,
    };
    for (const [name, doc] of Object.entries(docs)) {
      expect(String(doc), name).not.toContain('includeArchived');
    }
  });

  it('REQ-API-012 WP-823 AC4 the group membership picker offers no archived group', async () => {
    const group = (id: string, archivedAt: string | null) => ({
      id,
      code: id.toUpperCase(),
      name: `Group ${id}`,
      members: [],
      memberIds: [],
      archivedAt,
    });
    wrap(
      'DEVELOPER',
      <PartnerItem
        partner={{ ...partner, archivedAt: null }}
        groups={[group('g1', null), group('g2', ARCHIVED_AT)]}
        partnerSchema={{ type: 'object' }}
        envelopeSchemas={{}}
      />,
    );
    await userEvent.click(screen.getByRole('tab', { name: 'Groups' }));
    expect(screen.getByRole('checkbox', { name: 'Group g1 (G1)' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Group g2 (G2)' })).toBeNull();
  });
});

describe('WP-823 archive helpers', () => {
  it('REQ-WEB-005 WP-823 the filter reads from URL params and records', () => {
    expect(archive.showArchived(new URLSearchParams('archived=1'))).toBe(true);
    expect(archive.showArchived(new URLSearchParams('archived=true'))).toBe(true);
    expect(archive.showArchived(new URLSearchParams('archived=0'))).toBe(false);
    expect(archive.showArchived({ archived: ['1', '0'] })).toBe(true);
    expect(archive.showArchived({})).toBe(false);
  });

  it('REQ-WEB-014 WP-823 usages link to their item pages', () => {
    const at = (kind: Parameters<typeof archive.usageHref>[1]['kind']) =>
      archive.usageHref('acme', { kind, id: 'x 1' });
    expect(at('MAPPING')).toBe('/t/acme/config/mappings/x%201');
    expect(at('TRANSLATION_RULE')).toBe('/t/acme/config/translations/x%201');
    expect(at('PARTNER_GROUP')).toBe('/t/acme/config/partners?group=x%201');
    expect(at('ENVELOPE_PROFILE')).toBeNull();
    expect(
      archive.usageLabel({ kind: 'GRAMMAR', id: 'g', code: null, name: 'Orders', archived: false }),
    ).toBe('Grammar Orders');
  });

  it('REQ-API-012 WP-823 a bundle change that restores an archived item says Restore', () => {
    expect(
      bundleActionLabel({
        entityType: 'channel',
        code: 'A',
        action: 'UPDATE',
        before: { code: 'A', archived: true },
      }),
    ).toBe('Restore');
    expect(bundleActionLabel({ entityType: 'channel', code: 'A', action: 'UPDATE' })).toBe(
      'Update',
    );
    expect(bundleActionLabel({ entityType: 'channel', code: 'A', action: 'CREATE' })).toBe(
      'Create',
    );
  });
});
