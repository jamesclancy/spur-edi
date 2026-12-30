// @vitest-environment happy-dom
import { type Role, RoleProvider } from '@spur/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screenForPath } from '../src/lib/nav';
import { ACME, node, RETAILCO } from './trace-fixture.ts';

// WP-843: the Trace landing page (AC1 to AC5, AC10), partner names on trace cards (AC7) and the
// received file's derived partners on its card and details (AC9).

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => '/t/acme/trace',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
// The server gate reads the session; here it renders what it renders for a member.
vi.mock('../src/components/screen-placeholder', () => ({
  ScreenGate: ({ path, children }: { path: string[]; children: ReactNode }) => (
    <>
      <h1>{screenForPath(path)?.title}</h1>
      {children}
    </>
  ),
}));

const { TraceLanding } = await import('../src/components/trace/trace-landing');
const { NodeFacts } = await import('../src/components/trace/node-facts');
const { NodeDetails } = await import('../src/components/trace/node-details');
const { TenantProviders } = await import('../src/components/providers');
const { TraceRecentFilesQuery, TraceSearchQuery } = await import('../src/lib/trace-query');
const TracePage = (await import('../src/app/t/[tenant]/trace/page')).default;

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

const UUID = 'f7000000-0000-4000-8000-000000000003';
const UNKNOWN = 'f7000000-0000-4000-8000-0000000000ff';
const art = (id: string, hour: number, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'DOCUMENT',
  direction: 'IN',
  status: 'OK',
  businessRef: 'PO-4711',
  controlRef: null,
  filename: null,
  createdAt: `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`,
  fromPartner: RETAILCO,
  toPartner: ACME,
  ...extra,
});
const conn = (nodes: unknown[], more = false) => ({
  pageInfo: { hasNextPage: more },
  edges: nodes.map((node) => ({ node })),
});
const recent = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    art(`file-${i}`, 10 - i, {
      kind: 'FILE',
      businessRef: null,
      filename: `orders-${i}.edi`,
      fromPartner: null,
      toPartner: null,
    }),
  );

beforeEach(() => {
  nav.search = '';
  nav.push.mockReset();
  calls = [];
  answers = {
    TraceRecentFiles: () => ({ artifacts: conn(recent(2)) }),
    TraceSearch: (v) => ({
      byRef: conn(v.q === 'PO-4711' ? [art('doc-1', 8), art('doc-2', 9)] : []),
      byControl: conn(v.q === 'PO-4711' ? [art('doc-2', 9)] : []),
      ...(v.byFile ? { byFile: conn([]) } : {}),
      ...(v.byId ? { byId: v.id === UUID ? art(UUID, 7, { kind: 'FILE' }) : null } : {}),
    }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Call;
      calls.push(body);
      const answer = answers[body.operationName];
      return new Response(JSON.stringify({ data: answer?.(body.variables) ?? null }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderAs = (role: Role, ui: ReactNode = <TraceLanding />) =>
  render(
    <TenantProviders tenant="acme" role={role}>
      {ui}
    </TenantProviders>,
  );
const ops = (name: string) => calls.filter((c) => c.operationName === name);
const results = () => screen.getByRole('table', { name: 'Search results' });
const resultLinks = () =>
  within(results())
    .getAllByRole('link')
    .map((a) => [a.getAttribute('aria-label'), a.getAttribute('href')]);

/** What a sighted user reads: the text without the visually hidden parts. */
function visibleText(el: Element): string {
  const copy = el.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('.sr-only')) hidden.remove();
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
}

describe('WP-843 AC1 the Trace landing page', () => {
  it('Q-090 WP-843 AC1 /trace shows the Trace heading, the search form and the recent files', async () => {
    renderAs('VIEWER', await TracePage({ params: Promise.resolve({ tenant: 'acme' }) }));
    expect(screen.getByRole('heading', { level: 1, name: 'Trace' })).toBeTruthy();
    expect(
      screen.getByRole('searchbox', { name: 'Business ref, control ref, filename or artifact id' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Recent inbound files' })).toBeTruthy();
    expect(await screen.findByText('orders-0.edi')).toBeTruthy();
    expect(screen.queryByText('This screen is not built yet.')).toBeNull();
    // The left menu's Trace entry opens this path.
    expect(screenForPath(['trace'])?.path).toBe('trace');
  });
});

describe('WP-843 AC2 AC3 search', () => {
  it('REQ-WEB-005 WP-843 AC3 submitting puts the text in ?q=', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER');
    await user.type(screen.getByRole('searchbox'), '  PO-4711 ');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(nav.push).toHaveBeenCalledWith('/t/acme/trace?q=PO-4711');
    await user.clear(screen.getByRole('searchbox'));
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(nav.push).toHaveBeenLastCalledWith('/t/acme/trace');
  });

  it('REQ-WEB-005 REQ-WEB-010 WP-843 AC2 AC3 ?q=PO-4711 fills the input and lists matches, deduplicated, newest first', async () => {
    nav.search = 'q=PO-4711';
    renderAs('VIEWER');
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('PO-4711');
    await screen.findByRole('table', { name: 'Search results' });
    expect(resultLinks()).toEqual([
      ['Open trace of Inbound document PO-4711 (doc-2)', '/t/acme/trace/doc-2'],
      ['Open trace of Inbound document PO-4711 (doc-1)', '/t/acme/trace/doc-1'],
    ]);
    const search = ops('TraceSearch');
    expect(search).toHaveLength(1);
    expect(search[0]?.variables).toMatchObject({ q: 'PO-4711', byFile: true, byId: false });
    const first = within(results()).getAllByRole('row')[1] as HTMLElement;
    expect(visibleText(first)).toContain('RetailCo → Acme');
    expect(screen.queryByText(/More results exist/)).toBeNull();
  });

  it('REQ-WEB-010 WP-843 AC2 a UUID of an existing artifact lists it; an unknown one finds nothing', async () => {
    nav.search = `q=${UUID}`;
    const { unmount } = renderAs('VIEWER');
    await screen.findByRole('table', { name: 'Search results' });
    expect(resultLinks()).toEqual([
      [`Open trace of Inbound file PO-4711 (${UUID})`, `/t/acme/trace/${UUID}`],
    ]);
    unmount();
    nav.search = `q=${UNKNOWN}`;
    renderAs('VIEWER');
    expect(await screen.findByText('No artifact found')).toBeTruthy();
    expect(ops('TraceSearch').at(-1)?.variables).toMatchObject({ id: UNKNOWN, byId: true });
  });

  it('REQ-WEB-010 WP-843 AC2 more than 20 matches shows the refine note', async () => {
    answers.TraceSearch = () => ({
      byRef: conn([art('doc-1', 8)], true),
      byControl: conn([]),
      byFile: conn([]),
    });
    nav.search = 'q=PO';
    renderAs('VIEWER');
    expect(await screen.findByText('More results exist; refine the search.')).toBeTruthy();
  });

  it('REQ-WEB-005 WP-843 AC3 text under 2 characters runs no search', async () => {
    nav.search = 'q=P';
    renderAs('VIEWER');
    await screen.findByText('orders-0.edi');
    expect(ops('TraceSearch')).toHaveLength(0);
    expect(screen.queryByRole('table', { name: 'Search results' })).toBeNull();
  });

  it('WP-843 AC2 a failed search says so', async () => {
    answers.TraceSearch = () => null;
    nav.search = 'q=PO-4711';
    renderAs('VIEWER');
    // The console retries a query once, a second later.
    const alert = await screen.findByRole('alert', {}, { timeout: 3_000 });
    expect(alert.textContent).toMatch(/Could not load/);
  });
});

describe('WP-843 AC4 recent inbound files', () => {
  it('WP-843 AC4 lists the newest inbound files of the last 7 days, each opening its trace', async () => {
    answers.TraceRecentFiles = () => ({ artifacts: conn(recent(10)) });
    renderAs('VIEWER');
    const table = await screen.findByRole('table', { name: 'Recent inbound files' });
    await within(table).findByText('orders-0.edi');
    const links = within(table).getAllByRole('link');
    expect(links).toHaveLength(10);
    expect(links[0]?.getAttribute('href')).toBe('/t/acme/trace/file-0');
    expect(links[0]?.getAttribute('aria-label')).toBe('Open trace of Inbound file orders-0.edi');
    const vars = ops('TraceRecentFiles')[0]?.variables as { from: string; to: string };
    expect(Date.parse(vars.to) - Date.parse(vars.from)).toBe(7 * 24 * 3_600_000);
    expect(String(TraceRecentFilesQuery)).toMatch(/kind: FILE, direction: IN.*first: 10/);
    expect(screen.getByRole('link', { name: 'See all inbound files' }).getAttribute('href')).toBe(
      '/t/acme/inbound',
    );
  });

  it('Q-966 WP-843 AC4 with no files the empty state shows', async () => {
    answers.TraceRecentFiles = () => ({ artifacts: conn([]) });
    renderAs('VIEWER');
    expect(await screen.findByText('No inbound files in the last 7 days')).toBeTruthy();
  });
});

describe('WP-843 AC5 every role', () => {
  it('REQ-WEB-004 WP-843 AC5 viewer, operator, developer and admin see the same page', async () => {
    nav.search = 'q=PO-4711';
    const pages: string[] = [];
    for (const role of ['VIEWER', 'OPERATOR', 'DEVELOPER', 'ADMIN'] as const) {
      const { container, unmount } = renderAs(role);
      await screen.findByRole('table', { name: 'Search results' });
      await screen.findByText('orders-0.edi');
      expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Search']);
      pages.push(container.innerHTML);
      unmount();
    }
    expect(new Set(pages).size).toBe(1);
  });

  it('REQ-SEC-008 WP-843 AC5 the landing operations ask for no payload field', () => {
    for (const doc of [TraceSearchQuery, TraceRecentFilesQuery]) {
      expect(String(doc)).not.toMatch(/downloadUrl|\btree\b/);
    }
  });
});

describe('WP-843 AC10 keyboard', () => {
  it('REQ-WEB-007 WP-843 AC10 tab reaches the input, submit, every result and recent link and See all', async () => {
    const user = userEvent.setup();
    nav.search = 'q=PO-4711';
    renderAs('VIEWER');
    await screen.findByRole('table', { name: 'Search results' });
    await screen.findByText('orders-1.edi');
    const reached: string[] = [];
    for (let i = 0; i < 8; i++) {
      await user.tab();
      const el = document.activeElement as HTMLElement;
      reached.push(
        el.tagName === 'INPUT' ? 'input' : (el.getAttribute('aria-label') ?? el.textContent ?? ''),
      );
    }
    expect(reached).toEqual([
      'input',
      'Search',
      'Open trace of Inbound document PO-4711 (doc-2)',
      'Open trace of Inbound document PO-4711 (doc-1)',
      'Open trace of Inbound file orders-0.edi',
      'Open trace of Inbound file orders-1.edi',
      'See all inbound files',
      expect.any(String),
    ]);
    // Enter in the input submits.
    await user.click(screen.getByRole('searchbox'));
    await user.keyboard('{Enter}');
    expect(nav.push).toHaveBeenCalledWith('/t/acme/trace?q=PO-4711');
  });
});

const doc = node('doc', {
  kind: 'DOCUMENT',
  direction: 'IN',
  stage: 'PARSED',
  status: 'OK',
  fromPartner: RETAILCO,
  toPartner: ACME,
});
const root = node('in-file', { kind: 'FILE', direction: 'IN', stage: 'RECEIVED', status: 'OK' });
const partnersRow = (container: HTMLElement) =>
  [...container.querySelectorAll('dt')].find((dt) => dt.textContent === 'Partners')
    ?.nextElementSibling as HTMLElement;

describe('WP-843 AC7 partner names on cards', () => {
  it('WP-843 AC7 a card shows names, with the code in the title and in hidden text', () => {
    const { container } = render(<NodeFacts node={doc} />);
    const row = partnersRow(container);
    expect(visibleText(row)).toBe('RetailCo → Acme');
    const [from, to] = within(row).getAllByTestId('partner-name');
    expect(from?.getAttribute('title')).toBe('RetailCo (RETAILCO)');
    expect(to?.getAttribute('title')).toBe('Acme (ACME)');
    expect(from?.querySelector('.sr-only')?.textContent).toBe(' (code RETAILCO)');
  });

  it('WP-843 AC7 a missing partner shows –', () => {
    const { container } = render(<NodeFacts node={{ ...doc, toPartner: null }} />);
    expect(visibleText(partnersRow(container))).toBe('RetailCo → –');
  });

  it('WP-843 AC7 80-character names truncate with an ellipsis and keep the arrow visible', () => {
    const long = (code: string) => ({ id: code, code, name: `${code} `.repeat(20).slice(0, 80) });
    const { container } = render(
      <NodeFacts node={{ ...doc, fromPartner: long('A'), toPartner: long('B') }} />,
    );
    // The value column may shrink below its content, so the w-64 card keeps its width.
    expect(container.querySelector('dl')?.className).toContain('grid-cols-[auto_minmax(0,1fr)]');
    const row = partnersRow(container);
    expect(row.className).toContain('min-w-0');
    for (const name of within(row).getAllByTestId('partner-name')) {
      expect(name.className).toMatch(/\btruncate\b/);
      expect(name.className).toContain('max-w-full');
      expect(name.className).toContain('min-w-0');
    }
    const arrow = within(row).getByText('→');
    expect(arrow.className).toContain('shrink-0');
    // The arrow travels with the receiver, so a wrap puts "→ to" on the second line.
    expect(
      arrow.parentElement?.contains(within(row).getAllByTestId('partner-name')[1] as Node),
    ).toBe(true);
  });
});

function withRole(role: Role, ui: ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <RoleProvider value={role}>{ui}</RoleProvider>
    </QueryClientProvider>
  );
}

describe('WP-843 AC9 Q-1047 the received file on its card and details', () => {
  const derived = { kind: 'derived', from: RETAILCO, to: ACME } as const;

  it('WP-843 AC9 Q-1047 the root card shows the derived pair, several or none', () => {
    const { container, rerender } = render(<NodeFacts node={root} partners={derived} />);
    expect(visibleText(partnersRow(container))).toBe('RetailCo → Acme (from its documents)');
    rerender(<NodeFacts node={root} partners={{ kind: 'several' }} />);
    expect(visibleText(partnersRow(container))).toBe('Several partners');
    rerender(<NodeFacts node={root} partners={{ kind: 'none' }} />);
    expect(visibleText(partnersRow(container))).toBe('– → –');
  });

  it('WP-843 AC9 Q-1047 the root details show the derived partners as links with the note', () => {
    const { rerender } = render(
      withRole('VIEWER', <NodeDetails node={root} currentId="in-file" rootPartners={derived} />),
    );
    const details = screen.getByTestId('node-details');
    const from = within(details).getByRole('link', { name: 'RetailCo (RETAILCO)' });
    expect(from.getAttribute('href')).toBe('/t//config/partners/p-retailco');
    expect(from.parentElement?.textContent).toBe('RetailCo (RETAILCO) (from its documents)');
    const to = within(details).getByRole('link', { name: 'Acme (ACME)' });
    expect(to.parentElement?.textContent).toBe('Acme (ACME) (from its documents)');
    rerender(
      withRole(
        'VIEWER',
        <NodeDetails node={root} currentId="in-file" rootPartners={{ kind: 'several' }} />,
      ),
    );
    expect(within(details).getAllByText('Several partners')).toHaveLength(2);
    rerender(
      withRole(
        'VIEWER',
        <NodeDetails node={root} currentId="in-file" rootPartners={{ kind: 'none' }} />,
      ),
    );
    expect(within(details).queryByRole('link', { name: /RETAILCO/ })).toBeNull();
    expect(within(details).queryByText(/from its documents/)).toBeNull();
  });

  it('WP-843 AC9 a non-root node shows its own partners with no note', async () => {
    const { container } = render(<NodeFacts node={doc} />);
    expect(visibleText(partnersRow(container))).toBe('RetailCo → Acme');
    render(withRole('VIEWER', <NodeDetails node={doc} currentId="doc" />));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'RetailCo (RETAILCO)' })).toBeTruthy(),
    );
    expect(screen.queryByText(/from its documents/)).toBeNull();
  });
});
