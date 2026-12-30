// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scopedParams, unscopedParams, withScopedParams } from '../src/lib/scoped-params';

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

const { ErrorsScreen } = await import('../src/components/errors-screen');
const { TenantProviders } = await import('../src/components/providers');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

const errored = {
  id: 'e1',
  kind: 'FILE',
  direction: 'IN',
  stage: 'RECEIVED',
  status: 'ERROR',
  messageType: null,
  businessRef: 'PO-1',
  controlRef: null,
  filename: 'broken.edi',
  byteSize: 10,
  createdAt: '2026-12-21T09:01:00.000Z',
  ackState: 'NONE',
  ackDueAt: null,
  fromPartner: { id: 'p1', code: 'GLOBEX' },
  toPartner: null,
  channel: { id: 'c1', code: 'SFTP-IN' },
  error: { code: 'PARSE_SYNTAX', message: 'Unexpected end of file', details: null },
  mappingVersion: null,
};
const rejected = (n: number, partner = { id: 'p2', code: 'INITECH' }) => ({
  ...errored,
  id: `r${n}`,
  direction: 'OUT',
  stage: 'SENT',
  status: 'OK',
  filename: `sent-${n}.edi`,
  ackState: 'REJECTED',
  fromPartner: { id: 'self', code: 'ACME' },
  toPartner: partner,
  channel: { id: 'c3', code: 'AS2-OUT' },
  error: { code: 'ACK_REJECTED', message: `Interchange ${n} rejected`, details: null },
});
const page = (nodes: unknown[], endCursor: string | null = null) => ({
  artifacts: {
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
    edges: nodes.map((node) => ({ node })),
  },
});
const isRejectedList = (v: Record<string, unknown>) =>
  ((v.filter as { ackState?: string[] }).ackState ?? []).includes('REJECTED');
const run = {
  id: 'run-9',
  trigger: 'RESEND',
  status: 'RUNNING',
  counts: { pending: 1, ok: 0, error: 0 },
};

beforeEach(() => {
  nav.search = 'from=2026-12-21T00:00:00Z&to=2026-12-21T23:59:59Z';
  nav.push.mockReset();
  calls = [];
  answers = {
    ArtifactList: (v) =>
      isRejectedList(v)
        ? page([rejected(1), rejected(2, { id: 'p1', code: 'GLOBEX' })], 'cur-r')
        : page([errored], 'cur-e'),
    ResendArtifacts: () => ({
      resendArtifacts: {
        run,
        errors: [{ field: ['ids', '1'], code: 'ILLEGAL_TRANSITION', message: 'not sent yet' }],
      },
    }),
    RetryArtifacts: () => ({ retryArtifacts: { run, errors: [] } }),
    OutboundChannels: () => ({
      channels: [
        { id: 'c3', code: 'AS2-OUT', name: 'Globex AS2', direction: 'OUT' },
        { id: 'c4', code: 'SFTP-OUT', name: 'Initech SFTP', direction: 'OUT' },
      ],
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderAs(role: Role) {
  return render(
    <TenantProviders tenant="acme" role={role}>
      <ErrorsScreen />
    </TenantProviders>,
  );
}

const lists = (rejectedOnly: boolean) =>
  calls.filter(
    (c) => c.operationName === 'ArtifactList' && isRejectedList(c.variables) === rejectedOnly,
  );
/** The search params of the last navigation. */
const lastPush = () =>
  new URLSearchParams(String(nav.push.mock.calls.at(-1)?.[0] ?? '').split('?')[1]);

/** Both lists answered; cells re-render when the second list arrives. */
async function loaded() {
  await screen.findByText('sent-1.edi');
  await screen.findByText('broken.edi');
}
const rejectedTable = () => screen.getByRole('table', { name: 'Rejected by partner' });
const errorsTable = () => screen.getByRole('table', { name: 'Errors' });

describe('WP-507b rejected files in the Errors queue', () => {
  it('REQ-ACK-003 WP-507b AC1 a rejected file shows under Rejected by partner', async () => {
    renderAs('OPERATOR');
    await screen.findByText('sent-1.edi');
    const section = within(rejectedTable());
    const row = section.getByText('sent-1.edi').closest('tr') as HTMLElement;
    expect(within(row).getByText('ACK_REJECTED')).toBeTruthy();
    expect(within(row).getByText('INITECH')).toBeTruthy();
    expect(within(row).getByRole('link', { name: 'Open trace for sent-1.edi' })).toHaveProperty(
      'href',
      expect.stringContaining('/t/acme/trace/r1'),
    );
    expect(within(errorsTable()).queryByText('sent-1.edi')).toBeNull();
    expect(lists(true)[0]?.variables).toMatchObject({
      first: 50,
      after: null,
      filter: {
        from: '2026-12-21T00:00:00.000Z',
        to: '2026-12-21T23:59:59.000Z',
        kind: 'FILE',
        direction: 'OUT',
        ackState: ['REJECTED'],
      },
    });
    expect(lists(true)[0]?.variables.filter).not.toHaveProperty('status');
  });

  it('REQ-ACK-003 WP-507b AC1 rejected files group by code and by the receiving partner', async () => {
    nav.search += '&group=partner';
    renderAs('OPERATOR');
    const groups = await screen.findByRole('region', { name: 'Rejected groups on this page' });
    await screen.findByText('sent-1.edi');
    const initech = within(groups).getByRole('link', { name: 'INITECH: 1' });
    expect(initech.getAttribute('href')).toContain('rejected.partnerId=p2');
    expect(within(groups).getByRole('link', { name: 'GLOBEX: 1' })).toBeTruthy();
    cleanup();
    nav.search = nav.search.replace('&group=partner', '');
    renderAs('OPERATOR');
    const byCode = await screen.findByRole('region', { name: 'Rejected groups on this page' });
    await screen.findByText('sent-1.edi');
    expect(within(byCode).getByRole('link', { name: 'ACK_REJECTED: 2' })).toBeTruthy();
  });

  it('REQ-WEB-006 WP-507b AC2 a file whose ack becomes accepted leaves after the next refresh', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderAs('OPERATOR');
    await screen.findByText('sent-2.edi');
    answers.ArtifactList = (v) => (isRejectedList(v) ? page([rejected(1)]) : page([errored]));
    await vi.advanceTimersByTimeAsync(5_100);
    await waitFor(() => expect(screen.queryByText('sent-2.edi')).toBeNull());
    expect(screen.getByText('sent-1.edi')).toBeTruthy();
  });

  it('section 14 WP-507b AC3 the error section keeps status ERROR, retry and discard', async () => {
    renderAs('OPERATOR');
    await screen.findByText('broken.edi');
    expect(lists(false)[0]?.variables.filter).toMatchObject({ status: ['ERROR'] });
    expect(lists(false)[0]?.variables.filter).not.toHaveProperty('ackState');
    expect(within(errorsTable()).getByText('broken.edi')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'Select broken.edi' }));
    await user.click(screen.getByRole('button', { name: 'Retry selected (1)' }));
    expect(await screen.findByText(/Retry started run run-9/)).toBeTruthy();
    expect(calls.find((c) => c.operationName === 'RetryArtifacts')?.variables).toEqual({
      ids: ['e1'],
      scoped: false,
    });
    expect(screen.getByRole('button', { name: 'Discard selected (0)' })).toBeTruthy();
  });

  it('REQ-API-009 REQ-API-004 WP-507b AC4 resend sends the selected ids and shows the run and row errors', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR');
    await loaded();
    expect(within(rejectedTable()).queryByRole('button', { name: /Retry|Discard/ })).toBeNull();
    await user.click(
      screen.getByRole('checkbox', { name: 'Select all rejected files on this page' }),
    );
    await user.click(screen.getByRole('button', { name: 'Resend selected (2)' }));
    expect(await screen.findByText(/Resend started run run-9 \(RESEND, RUNNING\)/)).toBeTruthy();
    // grouped by code, then in page order
    expect(calls.find((c) => c.operationName === 'ResendArtifacts')?.variables).toEqual({
      ids: ['r1', 'r2'],
      channelId: null,
      scoped: false,
    });
    const row = within(rejectedTable()).getByText('sent-2.edi').closest('tr') as HTMLElement;
    expect(within(row).getByText('not sent yet')).toBeTruthy();
  });

  it('REQ-API-009 WP-507b AC4 resend to another outbound channel passes the channel id', async () => {
    const user = userEvent.setup();
    renderAs('OPERATOR');
    await loaded();
    await user.click(screen.getByRole('checkbox', { name: 'Select sent-1.edi' }));
    await user.click(screen.getByRole('button', { name: 'Resend selected to another channel' }));
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByLabelText('Channel');
    // the files went out on AS2-OUT, so only the other channel is offered
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2));
    await user.selectOptions(select, 'c4');
    await user.click(within(dialog).getByRole('button', { name: 'Resend' }));
    expect(await screen.findByText(/Resend started run run-9/)).toBeTruthy();
    expect(calls.find((c) => c.operationName === 'ResendArtifacts')?.variables).toEqual({
      ids: ['r1'],
      channelId: 'c4',
      scoped: false,
    });
  });

  it('REQ-API-009 WP-507b AC4 a failed resend request shows a message', async () => {
    answers.ResendArtifacts = () => {
      throw new Error('network down');
    };
    const user = userEvent.setup();
    renderAs('OPERATOR');
    await loaded();
    await user.click(screen.getByRole('checkbox', { name: 'Select sent-1.edi' }));
    await user.click(screen.getByRole('button', { name: 'Resend selected (1)' }));
    expect(await screen.findByText('Resend failed: network down')).toBeTruthy();
  });

  it('REQ-WEB-005 WP-507b AC5 each section pages with its own cursor in the URL', async () => {
    nav.search += '&after=cur-e0&rejected.after=cur-r0&rejected.partnerId=p2';
    renderAs('VIEWER');
    await screen.findByText('sent-1.edi');
    expect(lists(false)[0]?.variables).toMatchObject({ after: 'cur-e0' });
    expect(lists(false)[0]?.variables.filter).not.toHaveProperty('partnerId');
    expect(lists(true)[0]?.variables).toMatchObject({
      after: 'cur-r0',
      filter: { partnerId: 'p2' },
    });
    const user = userEvent.setup();
    const rejectedPages = screen.getByRole('navigation', { name: 'Rejected by partner pages' });
    await user.click(within(rejectedPages).getByRole('button', { name: 'Next page' }));
    const next = lastPush();
    expect(next.get('rejected.after')).toBe('cur-r');
    expect(next.get('after')).toBe('cur-e0');
    expect(next.get('rejected.partnerId')).toBe('p2');
    const errorPages = screen.getByRole('navigation', { name: 'Errors pages' });
    await user.click(within(errorPages).getByRole('button', { name: 'Next page' }));
    const other = lastPush();
    expect(other.get('after')).toBe('cur-e');
    expect(other.get('rejected.after')).toBe('cur-r0');
  });

  it('REQ-WEB-005 WP-507b AC5 a time range change returns both sections to their first page', async () => {
    nav.search = 'range=24h&after=cur-e0&rejected.after=cur-r0';
    renderAs('VIEWER');
    await screen.findByText('sent-1.edi');
    await userEvent.selectOptions(screen.getByLabelText('Time range'), '7d');
    const next = lastPush();
    expect(next.get('range')).toBe('7d');
    expect(next.has('after')).toBe(false);
    expect(next.has('rejected.after')).toBe(false);
  });

  it('REQ-WEB-004 WP-507b AC6 viewers see both sections and no actions', async () => {
    renderAs('VIEWER');
    await screen.findByText('sent-1.edi');
    expect(within(errorsTable()).getByText('broken.edi')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Resend|Retry|Discard/ })).toBeNull();
    expect(within(rejectedTable()).queryByRole('checkbox')).toBeNull();
    expect(
      within(rejectedTable()).getByRole('link', { name: 'Open trace for sent-1.edi' }),
    ).toBeTruthy();
  });

  it('REQ-WEB-004 WP-507b AC6 operators see the resend actions', async () => {
    renderAs('OPERATOR');
    await screen.findByText('sent-1.edi');
    expect(screen.getByRole('button', { name: 'Resend selected (0)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resend selected to another channel' })).toBeTruthy();
  });
});

describe('WP-507b scoped search params', () => {
  it('REQ-WEB-005 WP-507b AC5 a prefixed section sees its own params and the shared window', () => {
    const params = new URLSearchParams(
      'range=7d&group=partner&after=a&partnerId=p1&rejected.after=b&rejected.filename=x',
    );
    expect(Object.fromEntries(scopedParams(params, 'rejected.'))).toEqual({
      range: '7d',
      group: 'partner',
      after: 'b',
      filename: 'x',
    });
    const local = new URLSearchParams('range=7d&group=partner&partnerId=p2');
    expect(Object.fromEntries(withScopedParams(params, 'rejected.', local))).toEqual({
      range: '7d',
      group: 'partner',
      after: 'a',
      partnerId: 'p1',
      'rejected.partnerId': 'p2',
    });
    expect(Object.fromEntries(unscopedParams(params))).toEqual({
      range: '7d',
      group: 'partner',
      after: 'a',
      partnerId: 'p1',
    });
  });
});
