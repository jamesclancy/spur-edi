// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nameContainsText } from './fixtures/label-in-name';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => '/t/acme/runs',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { DocumentsScreen } = await import('../src/components/documents-screen');
const { OutboundScreen } = await import('../src/components/outbound-screen');
const { RunsScreen, RUN_POLL_MAX_CHECKS, RUN_POLL_MS } = await import(
  '../src/components/runs-screen'
);
const { TenantProviders } = await import('../src/components/providers');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

const artifact = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `a${n}`,
  kind: 'DOCUMENT',
  direction: 'IN',
  stage: 'PARSED',
  status: 'OK',
  messageType: 'ORDERS',
  businessRef: `PO-${n}`,
  controlRef: `0000${n}`,
  filename: null,
  byteSize: null,
  createdAt: '2026-12-21T09:01:00.000Z',
  ackState: 'NONE',
  ackDueAt: null,
  fromPartner: { id: 'p1', code: 'GLOBEX' },
  toPartner: null,
  channel: null,
  error: null,
  ...extra,
});
const outFile = (n: number, extra: Record<string, unknown> = {}) =>
  artifact(n, {
    kind: 'FILE',
    direction: 'OUT',
    stage: 'SENT',
    filename: `out-${n}.edi`,
    toPartner: { id: 'p1', code: 'GLOBEX' },
    channel: { id: 'c3', code: 'AS2-OUT' },
    ackState: 'OVERDUE',
    ackDueAt: '2026-12-21T10:00:00.000Z',
    ...extra,
  });
const page = (...nodes: unknown[]) => ({
  artifacts: {
    pageInfo: { hasNextPage: false, endCursor: null },
    edges: nodes.map((node) => ({ node })),
  },
});
const runNode = {
  id: 'run-9',
  trigger: 'SCHEDULE',
  status: 'OK',
  startedAt: '2026-12-21T09:01:00.000Z',
  endedAt: '2026-12-21T09:11:00.000Z',
  route: { id: 'r1', code: 'GLOBEX-ORDERS' },
  counts: { pending: 0, ok: 5, error: 0 },
};
const started = (trigger: string) => ({
  id: 'run-new',
  trigger,
  status: 'RUNNING',
  counts: { pending: 1, ok: 0, error: 0 },
});

beforeEach(() => {
  nav.search = 'from=2026-12-21T00:00:00Z&to=2026-12-21T23:59:59Z';
  nav.push.mockReset();
  calls = [];
  answers = {
    ArtifactList: ({ filter }) =>
      (filter as { kind: string }).kind === 'DOCUMENT'
        ? page(artifact(1), artifact(2, { direction: 'OUT', stage: 'TRANSLATED' }))
        : page(outFile(1), outFile(2, { ackState: 'ACCEPTED', ackDueAt: null })),
    RunList: () => ({
      runs: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [{ node: runNode }] },
    }),
    RunRouteRoutes: () => ({
      routes: [{ id: 'r1', code: 'GLOBEX-ORDERS', name: 'Globex orders' }],
    }),
    RunRoute: () => ({ runRoute: { run: started('MANUAL'), errors: [] } }),
    RetryArtifacts: () => ({ retryArtifacts: { run: started('RETRY'), errors: [] } }),
    ResendArtifacts: () => ({ resendArtifacts: { run: started('RESEND'), errors: [] } }),
    DiscardArtifacts: () => ({ discardArtifacts: { affected: 1, errors: [] } }),
    OutboundChannels: () => ({
      channels: [
        { id: 'c3', code: 'AS2-OUT', name: 'Globex AS2', direction: 'OUT' },
        { id: 'c4', code: 'SFTP-OUT', name: 'Initech SFTP', direction: 'OUT' },
        { id: 'c1', code: 'SFTP-IN', name: 'Inbox', direction: 'IN' },
      ],
    }),
    DocumentDetail: ({ id, withTree }) => ({
      artifact: {
        id,
        businessRef: 'PO-1',
        messageType: 'ORDERS',
        ...(withTree ? { tree: { segments: ['UNH'] } } : {}),
        children: [
          {
            id: 'a7',
            kind: 'DOCUMENT',
            direction: 'OUT',
            stage: 'TRANSLATED',
            status: 'OK',
            messageType: '850',
            businessRef: 'PO-1',
            filename: null,
            createdAt: '2026-12-21T09:02:00.000Z',
          },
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
const last = (op: string) => calls.findLast((c) => c.operationName === op)?.variables;

const SCREENS = [
  { name: 'Documents', ui: () => <DocumentsScreen />, op: 'ArtifactList', text: 'PO-1' },
  { name: 'Outbound', ui: () => <OutboundScreen />, op: 'ArtifactList', text: 'out-1.edi' },
  { name: 'Runs', ui: () => <RunsScreen />, op: 'RunList', text: 'GLOBEX-ORDERS' },
] as const;

describe.each(SCREENS)('$name list', ({ ui, op, text }) => {
  it('REQ-WEB-006 refetches every 5 seconds while visible and pauses when hidden', async () => {
    vi.useFakeTimers();
    renderAs('VIEWER', ui());
    await vi.advanceTimersByTimeAsync(100);
    expect(count(op)).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(count(op)).toBe(2);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(count(op)).toBe(2);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5_100);
    expect(count(op)).toBeGreaterThanOrEqual(3);
  });

  it('REQ-WEB-008 list times show in the user time zone with UTC on hover', async () => {
    renderAs('VIEWER', ui());
    await screen.findAllByText(text);
    const times = screen.getByRole('table').querySelectorAll('time');
    expect(times.length).toBeGreaterThan(0);
    for (const t of times) {
      expect(t.getAttribute('title')).toMatch(/^2026-12-21 \d\d:\d\d:00 UTC$/);
      expect(t.textContent).toMatch(/0[45]:0\d:00/); // TZ is America/New_York (UTC-5)
    }
  });
});

describe('URL filters', () => {
  it('REQ-WEB-005 Documents sends the URL filter under kind DOCUMENT', async () => {
    nav.search += '&status=ERROR&businessRef=PO&after=c1';
    renderAs('VIEWER', <DocumentsScreen />);
    await screen.findByText('PO-1');
    expect(last('ArtifactList')).toEqual({
      first: 50,
      after: 'c1',
      scoped: false,
      filter: {
        from: '2026-12-21T00:00:00.000Z',
        to: '2026-12-21T23:59:59.000Z',
        status: ['ERROR'],
        businessRef: 'PO',
        kind: 'DOCUMENT',
      },
    });
  });

  it('REQ-WEB-005 Outbound sends ackState under direction OUT and kind FILE', async () => {
    nav.search += '&ackState=OVERDUE&direction=IN';
    renderAs('VIEWER', <OutboundScreen />);
    await screen.findByText('out-1.edi');
    expect(last('ArtifactList')?.filter).toMatchObject({
      ackState: ['OVERDUE'],
      direction: 'OUT',
      kind: 'FILE',
    });
    expect(screen.getByLabelText('Ack state')).toBeTruthy();
  });

  it('REQ-WEB-005 Runs sends status, trigger, route and window from the URL', async () => {
    nav.search += '&status=OK,BOGUS&trigger=MANUAL&routeId=r1';
    renderAs('VIEWER', <RunsScreen />);
    await screen.findByText('GLOBEX-ORDERS');
    expect(last('RunList')).toEqual({
      first: 50,
      after: null,
      filter: {
        from: '2026-12-21T00:00:00.000Z',
        to: '2026-12-21T23:59:59.000Z',
        status: ['OK'],
        trigger: ['MANUAL'],
        routeId: 'r1',
      },
    });
    const row = screen.getByRole('row', { name: /GLOBEX-ORDERS/ });
    expect(within(row).getByText('10m 0s')).toBeTruthy();
    expect(within(row).getByText('5')).toBeTruthy();
  });
});

describe('role gating', () => {
  const ACTIONS = /View|Download|Retry|Resend|Discard|Run route now/;

  it('REQ-WEB-004 WP-842 AC10 a viewer sees no view, download, retry, resend, discard or run-route controls', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await screen.findByText('PO-1');
    expect(screen.queryByRole('button', { name: ACTIONS })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Details for ORDERS PO-1' }));
    await screen.findByText(/850/);
    expect(screen.queryByRole('tab', { name: /Tree|Raw/ })).toBeNull();
    expect(last('DocumentDetail')).toEqual({ id: 'a1', withTree: false });
    cleanup();
    renderAs('VIEWER', <OutboundScreen />);
    await screen.findByText('out-1.edi');
    expect(screen.queryByRole('button', { name: ACTIONS })).toBeNull();
    cleanup();
    renderAs('VIEWER', <RunsScreen />);
    await screen.findByText('GLOBEX-ORDERS');
    expect(screen.queryByRole('button', { name: ACTIONS })).toBeNull();
    expect(count('RunRouteRoutes')).toBe(0);
  });

  it('REQ-WEB-004 an operator sees tree, raw, retry and discard on Documents', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    const user = userEvent.setup();
    renderAs('OPERATOR', <DocumentsScreen />);
    await user.click(await screen.findByRole('button', { name: 'Details for ORDERS PO-1' }));
    const details = screen.getByRole('region', { name: 'Document details' });
    expect(await within(details).findByText(/850/)).toBeTruthy();
    await user.click(within(details).getByRole('tab', { name: 'Tree' }));
    expect(await within(details).findByText(/"UNH"/)).toBeTruthy();
    expect(last('DocumentDetail')).toEqual({ id: 'a1', withTree: true });
    await user.click(within(details).getByRole('tab', { name: 'Raw' }));
    // WP-842 AC11: the Raw tab shows the file that holds the document, read once.
    expect(await within(details).findByText("UNB+UNOA:3+S+R'https://dl.test/a1")).toBeTruthy();
    expect(within(details).getByText(/Showing the file that holds this document/)).toBeTruthy();
    expect(count('ArtifactDownload')).toBe(1);
    await user.click(within(details).getByRole('button', { name: 'Download raw bytes' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://dl.test/a1'));
    await user.click(screen.getByRole('button', { name: 'Retry ORDERS PO-1' }));
    expect(await screen.findByText(/Retry started run run-new \(RETRY, RUNNING\)/)).toBeTruthy();
    expect(last('RetryArtifacts')).toEqual({ ids: ['a1'], scoped: false });
    await user.click(screen.getByRole('button', { name: 'Discard ORDERS PO-2' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Discard' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(within(dialog).getByLabelText('Reason'), 'Duplicate');
    await user.click(confirm);
    expect(await screen.findByText('Discarded 1 of 1')).toBeTruthy();
    expect(last('DiscardArtifacts')).toEqual({ ids: ['a2'], reason: 'Duplicate' });
  });

  it('REQ-WEB-017 WP-842 AC10 an operator views an outbound file in a dialog', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR', <OutboundScreen />);
    await user.click(await screen.findByRole('button', { name: 'View out-1.edi' }));
    const dialog = await screen.findByRole('dialog', { name: 'out-1.edi' });
    expect(await within(dialog).findByText("UNB+UNOA:3+S+R'https://dl.test/a1")).toBeTruthy();
    expect(count('ArtifactDownload')).toBe(1);
  });

  it('REQ-WEB-004 an operator resends on Outbound and runs a route on Runs', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR', <OutboundScreen />);
    await user.click(await screen.findByRole('button', { name: 'Resend out-1.edi' }));
    expect(await screen.findByText(/Resend started run run-new \(RESEND/)).toBeTruthy();
    expect(last('ResendArtifacts')).toEqual({ ids: ['a1'], channelId: null, scoped: false });
    expect(
      screen.getByRole('button', { name: 'Resend to… another channel: out-2.edi' }),
    ).toBeTruthy();
    cleanup();
    renderAs('OPERATOR', <RunsScreen />);
    expect(await screen.findByRole('button', { name: 'Run route now' })).toBeTruthy();
  });

  it('section 14 failed actions show a message', async () => {
    const fail = () => {
      throw new Error('network down');
    };
    answers.RetryArtifacts = fail;
    answers.ResendArtifacts = fail;
    answers.RunRoute = fail;
    answers.DiscardArtifacts = fail;
    const user = userEvent.setup();
    renderAs('OPERATOR', <DocumentsScreen />);
    await user.click(await screen.findByRole('button', { name: 'Retry ORDERS PO-1' }));
    expect(await screen.findByText('Retry failed: network down')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Discard ORDERS PO-1' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason'), 'x');
    await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Discard failed: network down')).toBeTruthy();
    cleanup();
    renderAs('OPERATOR', <OutboundScreen />);
    await user.click(await screen.findByRole('button', { name: 'Resend out-1.edi' }));
    expect(await screen.findByText('Resend failed: network down')).toBeTruthy();
    cleanup();
    renderAs('OPERATOR', <RunsScreen />);
    await screen.findByRole('option', { name: /GLOBEX-ORDERS/ });
    await user.selectOptions(screen.getByLabelText('Route'), 'r1');
    await user.click(screen.getByRole('button', { name: 'Run route now' }));
    expect(await screen.findByText('Run route now failed: network down')).toBeTruthy();
  });
});

describe('Outbound resend to another channel', () => {
  it("REQ-WEB-007 SC 2.5.3 each row action's name contains its visible text and names the file", async () => {
    renderAs('OPERATOR', <OutboundScreen />);
    const resendTo = await screen.findByRole('button', {
      name: 'Resend to… another channel: out-1.edi',
    });
    const resend = screen.getByRole('button', { name: 'Resend out-1.edi' });
    const trace = screen.getByRole('link', { name: 'Open trace for out-1.edi' });
    for (const control of [resendTo, resend, trace]) {
      const name = control.getAttribute('aria-label') ?? '';
      expect(nameContainsText(name, control.textContent ?? ''), name).toBe(true);
    }
    expect(resendTo.getAttribute('aria-label')?.startsWith(resendTo.textContent ?? '')).toBe(true);
  });

  it('AC6 lists only outbound channels other than the current one and passes the chosen channelId to resendArtifacts', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR', <OutboundScreen />);
    await user.click(
      await screen.findByRole('button', { name: 'Resend to… another channel: out-1.edi' }),
    );
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: /SFTP-OUT/ });
    const options = within(dialog)
      .getAllByRole('option')
      .map((o) => o.textContent);
    // out-1.edi went out on AS2-OUT, and SFTP-IN is inbound: only SFTP-OUT is offered.
    expect(options).toEqual(['Choose a channel', 'SFTP-OUT · Initech SFTP']);
    const confirm = within(dialog).getByRole('button', { name: 'Resend' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.selectOptions(within(dialog).getByLabelText('Channel'), 'c4');
    await user.click(confirm);
    expect(await screen.findByText(/Resend started run run-new/)).toBeTruthy();
    expect(last('ResendArtifacts')).toEqual({ ids: ['a1'], channelId: 'c4', scoped: false });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Run route now', () => {
  it('REQ-API-009 run route now polls run(id) until the run ends, then shows the counts', async () => {
    let reads = 0;
    answers.RunStatus = ({ id }) => {
      reads += 1;
      const done = reads >= 3;
      return {
        run: {
          id,
          trigger: 'MANUAL',
          status: done ? 'OK' : 'RUNNING',
          endedAt: done ? '2026-12-21T12:00:00.000Z' : null,
          counts: done ? { pending: 0, ok: 1, error: 0 } : { pending: 1, ok: 0, error: 0 },
        },
      };
    };
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderAs('OPERATOR', <RunsScreen />);
    await screen.findByRole('option', { name: /GLOBEX-ORDERS/ });
    await user.selectOptions(screen.getByLabelText('Route'), 'r1');
    await user.click(screen.getByRole('button', { name: 'Run route now' }));
    expect(last('RunRoute')).toEqual({ routeId: 'r1' });
    expect(
      await screen.findByText(/Run route now started run run-new \(MANUAL, RUNNING\)/),
    ).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Run route now' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1_100);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await screen.findByText('Run run-new ended OK: 0 pending, 1 ok, 0 error')).toBeTruthy();
    expect(count('RunStatus')).toBe(3);
    expect(last('RunStatus')).toEqual({ id: 'run-new' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(count('RunStatus')).toBe(3); // polling stopped
  });

  const running = (id: unknown) => ({
    run: {
      id,
      trigger: 'MANUAL',
      status: 'RUNNING',
      endedAt: null,
      counts: { pending: 1, ok: 0, error: 0 },
    },
  });

  async function startRun() {
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const view = renderAs('OPERATOR', <RunsScreen />);
    await screen.findByRole('option', { name: /GLOBEX-ORDERS/ });
    await user.selectOptions(screen.getByLabelText('Route'), 'r1');
    await user.click(screen.getByRole('button', { name: 'Run route now' }));
    await screen.findByText(/Run route now started run run-new/);
    await vi.advanceTimersByTimeAsync(100);
    return view;
  }
  const button = () => screen.getByRole('button', { name: 'Run route now' }) as HTMLButtonElement;

  it('REQ-API-009 run route now stops polling at the limit, says so and re-enables the button', async () => {
    answers.RunStatus = ({ id }) => running(id);
    await startRun();
    expect(button().disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(RUN_POLL_MS * RUN_POLL_MAX_CHECKS + 1_000);
    expect(
      await screen.findByText(
        `Run run-new is still running after ${RUN_POLL_MAX_CHECKS} checks; stopped checking. Follow it in the Runs list`,
      ),
    ).toBeTruthy();
    expect(count('RunStatus')).toBe(RUN_POLL_MAX_CHECKS);
    expect(button().disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count('RunStatus')).toBe(RUN_POLL_MAX_CHECKS);
  });

  it('REQ-API-009 a failed run check shows an error and re-enables run route now', async () => {
    answers.RunStatus = () => {
      throw new Error('network down');
    };
    await startRun();
    await vi.advanceTimersByTimeAsync(5_000); // the query's one retry
    expect(await screen.findByText('Checking run run-new failed: network down')).toBeTruthy();
    expect(button().disabled).toBe(false);
    const checks = count('RunStatus');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count('RunStatus')).toBe(checks);
  });

  it('REQ-API-009 an empty run check shows a message and re-enables run route now', async () => {
    answers.RunStatus = () => ({ run: null });
    await startRun();
    expect(await screen.findByText('Run run-new was not found; check the Runs list')).toBeTruthy();
    expect(button().disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(count('RunStatus')).toBe(1);
  });

  it('REQ-API-009 run route now stops polling when the screen unmounts', async () => {
    answers.RunStatus = ({ id }) => running(id);
    const view = await startRun();
    await vi.advanceTimersByTimeAsync(RUN_POLL_MS * 2);
    const checks = count('RunStatus');
    expect(checks).toBeGreaterThanOrEqual(2);
    view.unmount();
    await vi.advanceTimersByTimeAsync(RUN_POLL_MS * 10);
    expect(count('RunStatus')).toBe(checks);
  });

  it('REQ-API-009 run route now pauses polling while the tab is hidden', async () => {
    answers.RunStatus = ({ id }) => running(id);
    await startRun();
    await vi.advanceTimersByTimeAsync(RUN_POLL_MS);
    const checks = count('RunStatus');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(RUN_POLL_MS * 10);
    expect(count('RunStatus')).toBe(checks);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(RUN_POLL_MS * 2 + 100);
    expect(count('RunStatus')).toBeGreaterThan(checks);
  });
});
