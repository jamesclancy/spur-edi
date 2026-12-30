// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => '/t/acme/errors',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { CommandPalette } = await import('../src/components/command-palette');
const { DashboardScreen } = await import('../src/components/dashboard-screen');
const { ErrorsScreen } = await import('../src/components/errors-screen');
const { InboundScreen } = await import('../src/components/inbound-screen');
const { TenantProviders } = await import('../src/components/providers');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

const artifact = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `a${n}`,
  kind: 'FILE',
  direction: 'IN',
  stage: 'RECEIVED',
  status: 'ERROR',
  messageType: null,
  businessRef: `PO-${n}`,
  controlRef: null,
  filename: `file-${n}.edi`,
  byteSize: 10,
  createdAt: '2026-12-21T09:01:00.000Z',
  fromPartner: { id: 'p1', code: 'GLOBEX' },
  toPartner: null,
  channel: { id: 'c1', code: 'SFTP-IN' },
  error: { code: 'PARSE_SYNTAX', message: 'Unexpected end of file', details: { line: 3 } },
  mappingVersion: null,
  ...extra,
});
const page = (...nodes: unknown[]) => ({
  artifacts: {
    pageInfo: { hasNextPage: false, endCursor: null },
    edges: nodes.map((node) => ({ node })),
  },
});
const run = {
  id: 'run-1',
  trigger: 'RETRY',
  status: 'RUNNING',
  counts: { pending: 2, ok: 0, error: 0 },
};

beforeEach(() => {
  nav.search = 'from=2026-12-21T00:00:00Z&to=2026-12-21T23:59:59Z';
  nav.push.mockReset();
  calls = [];
  answers = {
    // The Errors screen's "Rejected by partner" list (WP-507b) asks for ackState REJECTED.
    ArtifactList: (v) =>
      (v.filter as { ackState?: string[] }).ackState?.includes('REJECTED')
        ? page()
        : page(
            artifact(1),
            artifact(2, {
              fromPartner: { id: 'p2', code: 'INITECH' },
              error: {
                code: 'MAPPING_ERROR',
                message: 'boom',
                details: { mappingId: 'm1', line: 7 },
              },
            }),
          ),
    RetryArtifacts: () => ({ retryArtifacts: { run, errors: [] } }),
    ReprocessArtifacts: () => ({ reprocessArtifacts: { run, errors: [] } }),
    DiscardArtifacts: () => ({
      discardArtifacts: {
        affected: 1,
        errors: [
          { field: ['ids', 'a2'], code: 'ILLEGAL_TRANSITION', message: 'already discarded' },
        ],
      },
    }),
    ArtifactDownload: ({ id }) => ({ artifact: { id, downloadUrl: `https://dl.test/${id}` } }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      // The payload viewer (WP-842) GETs the presigned URL itself.
      if (url.startsWith('https://dl.test/')) return new Response(`UNB+UNOA:3+S+R'${url}`);
      const body = JSON.parse(init.body) as Call;
      calls.push(body);
      const answer = answers[body.operationName];
      return new Response(JSON.stringify({ data: answer?.(body.variables) ?? null }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

function renderAs(role: Role, ui: ReactNode) {
  return render(
    <TenantProviders tenant="acme" role={role}>
      {ui}
    </TenantProviders>,
  );
}

const count = (op: string) => calls.filter((c) => c.operationName === op).length;

describe('monitoring lists', () => {
  it('REQ-WEB-006 lists refetch every 5 seconds while visible and pause when hidden', async () => {
    vi.useFakeTimers();
    renderAs('OPERATOR', <InboundScreen />);
    await vi.advanceTimersByTimeAsync(100);
    expect(count('ArtifactList')).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(count('ArtifactList')).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(count('ArtifactList')).toBe(3);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(count('ArtifactList')).toBe(3);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5_100);
    expect(count('ArtifactList')).toBeGreaterThanOrEqual(4);
  });

  it('REQ-WEB-005 the list sends the URL filter under the screen base filter', async () => {
    nav.search += '&filename=file&status=OK';
    renderAs('VIEWER', <InboundScreen />);
    await screen.findByText('file-1.edi');
    expect(calls[0]?.variables).toMatchObject({
      first: 50,
      after: null,
      filter: {
        from: '2026-12-21T00:00:00.000Z',
        to: '2026-12-21T23:59:59.000Z',
        filename: 'file',
        status: ['OK'],
        direction: 'IN',
        kind: 'FILE',
      },
    });
  });

  it('REQ-WEB-008 list times show in the user time zone with UTC on hover', async () => {
    renderAs('OPERATOR', <ErrorsScreen />);
    await screen.findByText('file-1.edi');
    const times = document.querySelectorAll('time');
    expect(times.length).toBeGreaterThan(0);
    for (const t of times) {
      expect(t.getAttribute('title')).toBe('2026-12-21 09:01:00 UTC');
      expect(t.textContent).toContain('04:01:00'); // TZ is America/New_York
    }
  });
});

describe('role gating', () => {
  it('REQ-WEB-004 WP-842 AC10 a viewer sees no view, download or reprocess controls on Inbound', async () => {
    renderAs('VIEWER', <InboundScreen />);
    await screen.findByText('file-1.edi');
    expect(screen.queryByRole('button', { name: /View|Download|Reprocess/ })).toBeNull();
    expect(screen.getAllByRole('link', { name: /Open trace/ })).toHaveLength(2);
  });

  it('REQ-WEB-017 WP-842 AC10 an operator views a file in a dialog, resolving downloadUrl once', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR', <InboundScreen />);
    await user.click(await screen.findByRole('button', { name: 'View file-1.edi' }));
    const dialog = await screen.findByRole('dialog', { name: 'file-1.edi' });
    expect(await within(dialog).findByText("UNB+UNOA:3+S+R'https://dl.test/a1")).toBeTruthy();
    expect(count('ArtifactDownload')).toBe(1);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('REQ-WEB-004 an operator downloads through downloadUrl and reprocesses', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    renderAs('OPERATOR', <InboundScreen />);
    await userEvent.click(await screen.findByRole('button', { name: 'Download file-1.edi' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://dl.test/a1'));
    await userEvent.click(screen.getByRole('button', { name: 'Reprocess file-2.edi' }));
    expect(await screen.findByText(/Reprocess started run run-1/)).toBeTruthy();
    expect(calls.find((c) => c.operationName === 'ReprocessArtifacts')?.variables).toEqual({
      ids: ['a2'],
      scoped: false,
    });
  });

  it('REQ-WEB-004 a viewer sees no retry or discard controls on Errors', async () => {
    renderAs('VIEWER', <ErrorsScreen />);
    await screen.findByText('file-1.edi');
    expect(screen.queryByRole('button', { name: /Retry|Discard/ })).toBeNull();
  });

  it('REQ-WEB-004 Q-151 CR-020 a viewer sees the open mapping link to the mapping version', async () => {
    answers.ArtifactList = () =>
      page(
        artifact(3, {
          error: {
            code: 'MAPPING_ERROR',
            message: 'boom',
            details: { mappingId: 'm1', versionId: 'mv3', line: 12, column: 5 },
          },
          mappingVersion: { id: 'mv3', version: 3, mapping: { id: 'm1' } },
        }),
      );
    renderAs('VIEWER', <ErrorsScreen />);
    await screen.findByText('file-3.edi');
    expect(screen.getByRole('link', { name: 'Open mapping' }).getAttribute('href')).toBe(
      '/t/acme/config/mappings/m1?version=3&line=12',
    );
  });
});

describe('Errors work queue', () => {
  it('section 14 retry sends the selected ids and shows the returned run', async () => {
    renderAs('OPERATOR', <ErrorsScreen />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select file-1.edi' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select file-2.edi' }));
    await userEvent.click(screen.getByRole('button', { name: 'Retry selected (2)' }));
    expect(await screen.findByText(/Retry started run run-1 \(RETRY, RUNNING\)/)).toBeTruthy();
    expect(calls.find((c) => c.operationName === 'RetryArtifacts')?.variables).toEqual({
      ids: ['a2', 'a1'], // rows are sorted by group: MAPPING_ERROR first
      scoped: false,
    });
  });

  it('section 14 discard requires a reason and shows per-id errors next to the rows', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR', <ErrorsScreen />);
    await screen.findByText('file-2.edi');
    await user.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    await user.click(screen.getByRole('button', { name: 'Discard selected (2)' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Discard' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(within(dialog).getByLabelText('Reason'), '   ');
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(count('DiscardArtifacts')).toBe(0);
    await user.type(within(dialog).getByLabelText('Reason'), 'Duplicate file');
    await user.click(confirm);
    expect(await screen.findByText('Discarded 1 of 2')).toBeTruthy();
    expect(calls.find((c) => c.operationName === 'DiscardArtifacts')?.variables).toEqual({
      ids: ['a2', 'a1'], // rows are sorted by group: MAPPING_ERROR first
      reason: 'Duplicate file',
    });
    expect(screen.getByText('already discarded')).toBeTruthy();
  });

  it('section 14 a failed retry, discard or reprocess request shows a message', async () => {
    const fail = () => {
      throw new Error('network down');
    };
    answers.RetryArtifacts = fail;
    answers.DiscardArtifacts = fail;
    answers.ReprocessArtifacts = fail;
    const user = userEvent.setup();
    const errors = renderAs('OPERATOR', <ErrorsScreen />);
    await user.click(await screen.findByRole('checkbox', { name: 'Select file-1.edi' }));
    await user.click(screen.getByRole('button', { name: 'Retry selected (1)' }));
    expect(await screen.findByText('Retry failed: network down')).toBeTruthy();
    // the selection stays so the operator can try again
    await user.click(screen.getByRole('button', { name: 'Discard selected (1)' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason'), 'Duplicate file');
    await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Discard failed: network down')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    errors.unmount();
    renderAs('OPERATOR', <InboundScreen />);
    await user.click(await screen.findByRole('button', { name: 'Reprocess file-1.edi' }));
    expect(await screen.findByText('Reprocess failed: network down')).toBeTruthy();
  });

  it('section 14 groups by error code or partner and links MAPPING_* errors to the line', async () => {
    renderAs('OPERATOR', <ErrorsScreen />);
    const groups = await screen.findByRole('region', { name: 'Groups on this page' });
    await screen.findByText('file-1.edi');
    expect(within(groups).getByRole('link', { name: 'PARSE_SYNTAX: 1' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open mapping' }).getAttribute('href')).toBe(
      '/t/acme/config/mappings/m1?line=7',
    );
    await userEvent.click(screen.getByRole('radio', { name: 'Partner' }));
    expect(nav.push).toHaveBeenCalledWith(expect.stringContaining('group=partner'));
    cleanup();
    nav.search += '&group=partner&code=MAPPING_ERROR';
    renderAs('OPERATOR', <ErrorsScreen />);
    const partnerGroups = await screen.findByRole('region', { name: 'Groups on this page' });
    await screen.findByText('file-2.edi');
    expect(screen.queryByText('file-1.edi')).toBeNull();
    expect(
      within(partnerGroups).getByRole('link', { name: 'INITECH: 1' }).getAttribute('href'),
    ).toContain('partnerId=p2');
  });
});

describe('Dashboard', () => {
  it('section 14 every Dashboard number links to its filtered list', async () => {
    answers.Dashboard = () => ({
      stats: {
        totals: { filesReceived: 3, documents: 4, filesSent: 1, errors: 2, ackOverdue: 5 },
        series: [
          {
            at: '2026-12-21T09:00:00.000Z',
            filesReceived: 7,
            documents: 0,
            filesSent: 0,
            errors: 1,
          },
        ],
        errorsByCode: [
          { key: 'PARSE_SYNTAX', count: 2 },
          { key: 'ACK_REJECTED', count: 1 },
        ],
      },
      channels: [
        {
          id: 'c1',
          code: 'SFTP-IN',
          name: 'Inbox',
          direction: 'IN',
          active: true,
          lastSuccessAt: '2026-12-21T11:55:00.000Z',
        },
      ],
      runs: { edges: [] },
    });
    renderAs('VIEWER', <DashboardScreen />);
    const overdue = await screen.findByRole('link', { name: '5' });
    expect(overdue.getAttribute('href')).toContain('/t/acme/outbound?');
    expect(overdue.getAttribute('href')).toContain('ackState=OVERDUE');
    expect(screen.getByRole('link', { name: '7' }).getAttribute('href')).toBe(
      '/t/acme/inbound?from=2026-12-21T09%3A00%3A00.000Z&to=2026-12-21T09%3A59%3A59.999Z',
    );
    expect(screen.getByRole('link', { name: 'PARSE_SYNTAX: 2' }).getAttribute('href')).toContain(
      'code=PARSE_SYNTAX',
    );
    const rejected = screen.getByRole('link', { name: 'ACK_REJECTED: 1' }).getAttribute('href');
    expect(rejected).toContain('/t/acme/errors?');
    expect(rejected).toContain('rejected.code=ACK_REJECTED');
    expect(new URLSearchParams(rejected?.split('?')[1]).has('code')).toBe(false);
    expect(screen.getByRole('link', { name: 'SFTP-IN' }).getAttribute('href')).toContain(
      'channelId=c1',
    );
    expect(calls[0]?.variables).toMatchObject({ bucket: 'HOUR' });
  });
});

describe('command palette', () => {
  beforeEach(() => {
    answers.PaletteArtifacts = ({ q }) => ({
      byRef: {
        edges: q === 'PO-4711' ? [{ node: { ...artifact(9), businessRef: 'PO-4711' } }] : [],
      },
      byControl: { edges: [] },
      byFile: { edges: [] },
    });
    answers.PalettePartners = ({ q }) => ({
      partners: {
        edges: 'globex buyer'.includes(String(q).toLowerCase())
          ? [{ node: { id: 'p1', code: 'GLOBEX', name: 'Globex Buyer' } }]
          : [],
      },
    });
    answers.PaletteConfig = () => ({
      channels: [],
      routes: [],
      translationRules: [],
      grammars: [],
      mappings: [],
      codeLists: [],
    });
  });

  it('WP-722 AC3 REQ-WEB-010 the server-rendered search button has no ready marker', () => {
    const viewer: Role = 'VIEWER';
    const html = renderToString(
      <TenantProviders tenant="acme" role={viewer}>
        <CommandPalette />
      </TenantProviders>,
    );
    expect(html).toContain('aria-keyshortcuts="Control+K Meta+K"');
    expect(html).not.toContain('data-shortcuts');
  });

  it('WP-722 AC3 REQ-WEB-010 the search button carries the ready marker once Ctrl-K is listened for', async () => {
    renderAs('VIEWER', <CommandPalette />);
    const button = screen.getByRole('button', { name: /Search/ });
    await waitFor(() => expect(button.getAttribute('data-shortcuts')).toBe('ready'));
  });

  it('REQ-WEB-010 Ctrl-K opens the palette, a reference lists the artifact and Enter opens its trace', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <CommandPalette />);
    await user.keyboard('{Control>}k{/Control}');
    const input = await screen.findByRole('combobox');
    await user.type(input, 'PO-4711');
    await screen.findByRole('option', { name: /PO-4711/ });
    await user.keyboard('{Enter}');
    expect(nav.push).toHaveBeenCalledWith('/t/acme/trace/a9');
  });

  it('REQ-WEB-004 Q-151 a viewer sees config results and Enter opens the partner item path', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <CommandPalette />);
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox'), 'GLOBEX');
    await screen.findByRole('option', { name: /GLOBEX · Globex Buyer/ });
    expect(count('PaletteConfig')).toBe(1);
    expect(count('PalettePartners')).toBeGreaterThan(0);
    await user.keyboard('{Enter}');
    expect(nav.push).toHaveBeenCalledWith('/t/acme/config/partners/p1');
  });

  it('REQ-WEB-010 Q-140 a partner code lists the partner and Enter opens its item path', async () => {
    const user = userEvent.setup();
    renderAs('DEVELOPER', <CommandPalette />);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
    });
    await user.type(await screen.findByRole('combobox'), 'GLOBEX');
    await screen.findByRole('option', { name: /GLOBEX · Globex Buyer/ });
    await user.keyboard('{Enter}');
    expect(nav.push).toHaveBeenCalledWith('/t/acme/config/partners/p1');
  });

  it('REQ-WEB-010 REQ-API-007 partners are searched on the server, so any partner is found', async () => {
    // A tenant with more partners than one page: the palette must ask the server, not filter the
    // first 200 in the browser.
    answers.PalettePartners = ({ q }) => ({
      partners: {
        edges: q === 'ZETA' ? [{ node: { id: 'p999', code: 'ZETA', name: 'Partner 999' } }] : [],
      },
    });
    const user = userEvent.setup();
    renderAs('VIEWER', <CommandPalette />);
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox'), 'ZETA');
    await screen.findByRole('option', { name: /ZETA · Partner 999/ });
    const searches = calls.filter((c) => c.operationName === 'PalettePartners');
    expect(searches.at(-1)?.variables).toEqual({ q: 'ZETA' });
    expect(searches.every((c) => String(c.variables.q).length >= 2)).toBe(true);
    await user.keyboard('{Enter}');
    expect(nav.push).toHaveBeenCalledWith('/t/acme/config/partners/p999');
  });
});
