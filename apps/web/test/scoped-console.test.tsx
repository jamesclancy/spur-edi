// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { node } from './trace-fixture';

/** Props for a viewer (a JSX `role` literal reads as an ARIA role to the linter). */
const asViewer = { role: 'VIEWER' as const };

// WP-808 AC3 and the console side of AC4: what a partner-scoped member sees (REQ-SEC-015,
// Q-966, Q-1041). Their navigation lists only the scoped screens, a direct visit to a hidden
// config path shows the not-authorized page without asking the API, and the monitoring screens
// ask for no field the API refuses them. The API enforces all of it anyway (REQ-WEB-004).

const state = vi.hoisted(() => ({
  role: 'VIEWER' as string,
  scope: { partners: [] } as { partners: { id: string }[] } | null,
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
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/t/acme/documents',
  useSearchParams: () => new URLSearchParams('from=2026-12-21T00:00:00Z&to=2026-12-21T23:59:59Z'),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
// The header's palette and tenant switcher have their own tests.
vi.mock('../src/components/command-palette', () => ({ CommandPalette: () => null }));
vi.mock('../src/components/tenant-switcher', () => ({ TenantSwitcher: () => null }));

const { visibleScreens, screenForPath, SCREENS } = await import('../src/lib/nav');
const { AppShell } = await import('../src/components/app-shell');
const { TenantProviders } = await import('../src/components/providers');
const { ScreenGate } = await import('../src/components/screen-placeholder');
const { NotAuthorized } = await import('../src/components/not-authorized');
const { DocumentsScreen } = await import('../src/components/documents-screen');
const { InboundScreen } = await import('../src/components/inbound-screen');
const { OutboundScreen } = await import('../src/components/outbound-screen');
const { DashboardScreen } = await import('../src/components/dashboard-screen');
const { NodeDetails } = await import('../src/components/trace/node-details');

type PageProps = {
  params: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string>>;
};
type Page = (props: PageProps) => Promise<ReactElement | null> | ReactElement | null;
/** The pages under /t/[tenant] these tests open (static imports, as Vite needs). */
const PAGES: Record<string, () => Promise<{ default: unknown }>> = {
  'config/channels': () => import('../src/app/t/[tenant]/config/channels/page'),
  'config/channels/[id]': () => import('../src/app/t/[tenant]/config/channels/[id]/page'),
  'config/routes': () => import('../src/app/t/[tenant]/config/routes/page'),
  'config/routes/[id]': () => import('../src/app/t/[tenant]/config/routes/[id]/page'),
  'config/translations': () => import('../src/app/t/[tenant]/config/translations/page'),
  'config/translations/[id]': () => import('../src/app/t/[tenant]/config/translations/[id]/page'),
  'config/grammars': () => import('../src/app/t/[tenant]/config/grammars/page'),
  'config/grammars/[id]': () => import('../src/app/t/[tenant]/config/grammars/[id]/page'),
  'config/grammars/[id]/reference': () =>
    import('../src/app/t/[tenant]/config/grammars/[id]/reference/page'),
  'config/mappings': () => import('../src/app/t/[tenant]/config/mappings/page'),
  'config/mappings/[id]': () => import('../src/app/t/[tenant]/config/mappings/[id]/page'),
  'config/code-lists': () => import('../src/app/t/[tenant]/config/code-lists/page'),
  'config/code-lists/[id]': () => import('../src/app/t/[tenant]/config/code-lists/[id]/page'),
  'config/counters': () => import('../src/app/t/[tenant]/config/counters/page'),
  'config/partners': () => import('../src/app/t/[tenant]/config/partners/page'),
  'config/partners/[id]': () => import('../src/app/t/[tenant]/config/partners/[id]/page'),
  runs: () => import('../src/app/t/[tenant]/runs/page'),
  documents: () => import('../src/app/t/[tenant]/documents/page'),
  inbound: () => import('../src/app/t/[tenant]/inbound/page'),
  outbound: () => import('../src/app/t/[tenant]/outbound/page'),
  trace: () => import('../src/app/t/[tenant]/trace/page'),
  'trace/[artifactId]': () => import('../src/app/t/[tenant]/trace/[artifactId]/page'),
};
const page = async (path: string) =>
  (await (PAGES[path] as () => Promise<{ default: unknown }>)()).default as Page;

/** Every config page a scoped member may not open, with the params it takes. */
const HIDDEN_CONFIG = [
  'config/channels',
  'config/channels/[id]',
  'config/routes',
  'config/routes/[id]',
  'config/translations',
  'config/translations/[id]',
  'config/grammars',
  'config/grammars/[id]',
  'config/grammars/[id]/reference',
  'config/mappings',
  'config/mappings/[id]',
  'config/code-lists',
  'config/code-lists/[id]',
  'config/counters',
];

const open = async (path: string) =>
  (await page(path))({
    params: Promise.resolve({ tenant: 'acme', id: 'x1' }),
    searchParams: Promise.resolve({}),
  });

const SCOPED_VIEWER = ['Dashboard', 'Inbound', 'Documents', 'Outbound', 'Trace', 'Partners'];

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

beforeEach(() => {
  state.role = 'VIEWER';
  state.scope = { partners: [] };
  serverQuery.mockReset();
  calls = [];
  answers = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Call;
      calls.push(body);
      return new Response(
        JSON.stringify({ data: answers[body.operationName]?.(body.variables) ?? null }),
        { headers: { 'content-type': 'application/json' } },
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const last = (op: string) => calls.findLast((c) => c.operationName === op)?.variables;

function renderScoped(role: 'VIEWER' | 'OPERATOR', ui: ReactNode) {
  return render(
    <TenantProviders tenant="acme" role={role} scoped>
      {ui}
    </TenantProviders>,
  );
}

describe('WP-808 AC3 navigation for scoped members', () => {
  it('REQ-SEC-015 WP-808 AC3 a scoped viewer sees only the listed areas', () => {
    expect(visibleScreens('VIEWER', true).map((s) => s.title)).toEqual(SCOPED_VIEWER);
  });

  it('REQ-SEC-015 WP-808 AC3 a scoped operator also sees Errors', () => {
    expect(visibleScreens('OPERATOR', true).map((s) => s.title)).toEqual([
      'Dashboard',
      'Errors',
      ...SCOPED_VIEWER.slice(1),
    ]);
  });

  it('REQ-WEB-004 WP-808 an unscoped member keeps every screen of their role', () => {
    expect(visibleScreens('VIEWER')).toEqual(visibleScreens('VIEWER', false));
    expect(visibleScreens('ADMIN')).toHaveLength(SCREENS.length);
  });

  it('REQ-SEC-015 WP-808 AC3 the shell lists only the scoped screens and says the member is scoped', () => {
    render(
      <TenantProviders tenant="acme" {...asViewer} scoped>
        <AppShell tenant="acme" {...asViewer} scoped userName="Vera" tenants={[]}>
          <p>content</p>
        </AppShell>
      </TenantProviders>,
    );
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(SCOPED_VIEWER);
    expect(within(nav).queryByRole('heading', { name: 'Admin' })).toBeNull();
    expect(screen.getByText(/Vera · viewer · scoped/)).toBeTruthy();
  });
});

describe('WP-808 AC3 direct visits to hidden paths', () => {
  for (const path of HIDDEN_CONFIG) {
    it(`REQ-SEC-015 WP-808 AC3 a scoped viewer opening /${path} sees not authorized and no query is made`, async () => {
      render((await open(path)) as ReactElement);
      expect(screen.getByRole('heading', { name: 'Not authorized' })).toBeTruthy();
      expect(serverQuery).not.toHaveBeenCalled();
    });
  }

  it('REQ-SEC-015 WP-808 AC3 /config/channels names the screen on the not-authorized page', async () => {
    render((await open('config/channels')) as ReactElement);
    expect(screen.getByText('You do not have access to the Channels screen.')).toBeTruthy();
  });

  it('REQ-WEB-004 WP-808 an unscoped viewer still opens /config/channels read-only', async () => {
    state.scope = null;
    serverQuery.mockResolvedValue({ channels: [], egressAddresses: [] });
    await open('config/channels');
    expect(serverQuery).toHaveBeenCalledTimes(1);
  });

  it('Q-1041 Q-1062 WP-808 AC3 the Runs screen is hidden from a scoped member', async () => {
    const gate = (await open('runs')) as ReactElement<Parameters<typeof ScreenGate>[0]>;
    render((await ScreenGate(gate.props)) as ReactElement);
    expect(screen.getByRole('heading', { name: 'Not authorized' })).toBeTruthy();
    expect(screenForPath(['runs'])?.title).toBe('Runs');
  });

  it('REQ-SEC-015 WP-808 AC3 the monitoring screens stay open to a scoped member', async () => {
    for (const path of ['documents', 'inbound', 'outbound', 'trace']) {
      const gate = (await open(path)) as ReactElement<Parameters<typeof ScreenGate>[0]>;
      const shown = (await ScreenGate(gate.props)) as ReactElement;
      expect(shown.type).not.toBe(NotAuthorized);
    }
  });

  it('Q-1041 WP-808 the Partners pages read partners but not partner groups for a scoped member', async () => {
    serverQuery.mockImplementation(async (doc: unknown) =>
      String(doc).includes('query ConfigPartner(')
        ? { partner: null }
        : { partners: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] } },
    );
    await open('config/partners');
    await open('config/partners/[id]');
    const sent = serverQuery.mock.calls.map(([doc]) => String(doc));
    expect(sent.some((d) => d.includes('query ConfigPartners('))).toBe(true);
    expect(sent.some((d) => d.includes('partnerGroups('))).toBe(false);
  });

  it('Q-1041 WP-808 the trace page leaves out route, channel and mapping for a scoped member', async () => {
    serverQuery.mockResolvedValue({ trace: { root: { id: 'a1' }, nodes: [], edges: [] } });
    await (await page('trace/[artifactId]'))({
      params: Promise.resolve({ tenant: 'acme', artifactId: 'a1' }),
      searchParams: Promise.resolve({}),
    });
    expect(serverQuery).toHaveBeenCalledWith(
      expect.anything(),
      { artifactId: 'a1', scoped: true },
      { tenant: 'acme' },
    );
  });
});

const doc = {
  id: 'a1',
  kind: 'DOCUMENT',
  direction: 'IN',
  stage: 'PARSED',
  status: 'ERROR',
  editype: 'EDIFACT',
  messageType: 'ORDERS',
  businessRef: 'PO-1',
  controlRef: '1',
  filename: 'in-1.edi',
  byteSize: 10,
  createdAt: '2026-12-21T09:01:00.000Z',
  ackState: 'NONE',
  ackDueAt: null,
  fromPartner: { id: 'p-retail', code: 'RETAILCO' },
  toPartner: null,
  error: null,
};
const list = (...nodes: unknown[]) => ({
  artifacts: {
    pageInfo: { hasNextPage: false, endCursor: null },
    edges: nodes.map((n) => ({ node: n })),
  },
});

describe('WP-808 AC4 monitoring screens for a scoped member', () => {
  it('REQ-SEC-015 WP-808 AC4 Documents asks without refused fields and retry reports the run without counts', async () => {
    answers.ArtifactList = () => list(doc);
    answers.RetryArtifacts = () => ({
      retryArtifacts: { run: { id: 'run-1', trigger: 'RETRY', status: 'RUNNING' }, errors: [] },
    });
    renderScoped('OPERATOR', <DocumentsScreen />);
    await screen.findByText('PO-1');
    expect(last('ArtifactList')).toMatchObject({ scoped: true });
    await userEvent.click(screen.getByRole('button', { name: 'Retry ORDERS PO-1' }));
    expect(
      await screen.findByText('Retry started run run-1 (RETRY, RUNNING)', { exact: false }),
    ).toBeTruthy();
    expect(last('RetryArtifacts')).toEqual({ ids: ['a1'], scoped: true });
  });

  it('Q-1041 WP-808 Inbound and Outbound show no channel, and no resend to another channel', async () => {
    answers.ArtifactList = ({ filter }) =>
      (filter as { direction?: string }).direction === 'OUT'
        ? list({ ...doc, kind: 'FILE', direction: 'OUT', stage: 'SENT', filename: 'out-1.edi' })
        : list({ ...doc, kind: 'FILE' });
    const { unmount } = renderScoped('OPERATOR', <InboundScreen />);
    await screen.findByText('in-1.edi');
    expect(screen.queryByRole('columnheader', { name: 'Channel' })).toBeNull();
    unmount();
    renderScoped('OPERATOR', <OutboundScreen />);
    await screen.findByText('out-1.edi');
    expect(screen.queryByRole('columnheader', { name: 'Channel' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Resend out-1.edi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Resend to/ })).toBeNull();
    expect(last('ArtifactList')).toMatchObject({ scoped: true });
  });

  it('Q-1041 WP-808 the Dashboard shows no channel health or runs to a scoped member', async () => {
    answers.Dashboard = () => ({
      stats: {
        totals: { filesReceived: 1, documents: 2, filesSent: 0, errors: 0, ackOverdue: 0 },
        series: [],
        errorsByCode: [],
      },
    });
    renderScoped('VIEWER', <DashboardScreen />);
    expect(await screen.findByText('No errors in this range.')).toBeTruthy();
    expect(last('Dashboard')).toMatchObject({ scoped: true });
    expect(screen.queryByRole('heading', { name: 'Channel health' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Latest runs' })).toBeNull();
  });

  it('Q-1041 WP-808 trace node details leave out route, channel and mapping rows', () => {
    const n = node('d1', {
      kind: 'DOCUMENT',
      direction: 'IN',
      stage: 'PARSED',
      status: 'OK',
      route: undefined,
      channel: undefined,
      mappingVersion: undefined,
    });
    renderScoped('VIEWER', <NodeDetails node={n} currentId="d1" />);
    const details = screen.getByTestId('node-details');
    expect(within(details).queryByText('Route')).toBeNull();
    expect(within(details).queryByText('Channel')).toBeNull();
    expect(within(details).queryByText('Mapping version')).toBeNull();
    expect(within(details).getByText('From partner')).toBeTruthy();
  });
});
