// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WP-805: email invitations in the console. The users screen invites, lists, resends and revokes
// (AC1, AC2); `/invite/[token]` previews and accepts with one generic message (AC4, AC5).

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh, replace: nav.replace }),
  usePathname: () => '/t/acme/admin/users',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
const serverQuery = vi.hoisted(() => vi.fn());
vi.mock('../src/server/graphql', () => ({ serverQuery }));

const { UsersScreen } = await import('../src/components/admin/users-screen');
const { TenantProviders } = await import('../src/components/providers');
const invitePage = await import('../src/app/invite/[token]/page');
const { GraphQLRequestError } = await import('../src/lib/graphql');
const { INVITATION_UNAVAILABLE } = await import('../src/lib/invitations');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let requested: string[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};
let headersSent: Record<string, string>[] = [];

/** A well-formed token: 43 base64url characters, as the API issues them. */
const TOKEN = 'Tk3n_abcdefghijklmnopqrstuvwxyz0123456789-A';
const ADA = { id: 'u1', email: 'ada@acme.example', name: 'Ada Admin' };
const MEMBERS = [{ role: 'ADMIN' as const, user: ADA, scope: null }];
const IN_A_WEEK = '2027-01-06T12:00:00.000Z';
const PENDING = {
  id: 'i1',
  email: 'new.person@acme.example',
  role: 'OPERATOR' as const,
  createdAt: '2026-12-30T12:00:00.000Z',
  expiresAt: IN_A_WEEK,
  invitedBy: { id: 'u1', name: 'Ada Admin', email: ADA.email },
  scope: null,
};
const EXPIRED = {
  ...PENDING,
  id: 'i2',
  email: 'late@acme.example',
  expiresAt: '2020-01-01T00:00:00.000Z',
};

beforeEach(() => {
  for (const f of Object.values(nav)) f.mockReset();
  serverQuery.mockReset();
  calls = [];
  requested = [];
  headersSent = [];
  answers = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: unknown; headers: Record<string, string> }) => {
      requested.push(url);
      headersSent.push(init.headers);
      const body = JSON.parse(String(init.body)) as Call;
      calls.push(body);
      const answer = answers[body.operationName]?.(body.variables);
      const payload =
        answer instanceof Error
          ? { data: null, errors: [{ message: answer.message, extensions: { code: 'NOT_FOUND' } }] }
          : { data: answer ?? null };
      return new Response(JSON.stringify(payload), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ops = (op: string) => calls.filter((c) => c.operationName === op).map((c) => c.variables);
const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ');

function renderUsers(role: Role = 'ADMIN', invitations = [PENDING, EXPIRED]) {
  return render(
    <TenantProviders tenant="acme" role={role}>
      <UsersScreen
        members={MEMBERS}
        pageInfo={{ hasNextPage: false }}
        invitations={invitations}
        now="2026-12-30T12:00:00.000Z"
      />
    </TenantProviders>,
  );
}

describe('WP-805 AC1 invite by email, pending list, resend and revoke', () => {
  it('REQ-WEB-014 AC1 inviting a new email reports the invitation and its expiry, then refreshes the list', async () => {
    answers.InviteUser = ({ email, role }) => ({
      inviteUser: {
        membership: null,
        invitation: { id: 'i9', email, role, expiresAt: IN_A_WEEK },
        errors: [],
      },
    });
    renderUsers();
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Email'), 'new.person@acme.example');
    await userEvent.selectOptions(within(form).getByLabelText('Role'), 'OPERATOR');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    const status = await within(form).findByRole('status');
    expect(text(status)).toContain('Invitation sent to new.person@acme.example');
    expect(text(status)).toContain('2027');
    expect(ops('InviteUser')).toEqual([{ email: 'new.person@acme.example', role: 'OPERATOR' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-WEB-014 AC1 the Q-072 hint about people who have signed in once is gone', () => {
    renderUsers();
    const form = screen.getByRole('form', { name: 'Invite a user' });
    expect(text(form)).not.toMatch(/signed in to Spur once|No email is sent/);
    expect(text(form)).toMatch(/email/i);
  });

  it('REQ-WEB-014 AC1 a duplicate pending invitation shows the API message on the email field', async () => {
    answers.InviteUser = () => ({
      inviteUser: {
        membership: null,
        invitation: null,
        errors: [
          {
            field: ['email'],
            code: 'CONFLICT',
            message: 'This email already has a pending invitation; resend or revoke it',
          },
        ],
      },
    });
    renderUsers();
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Email'), 'new.person@acme.example');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    expect(text(await within(form).findByRole('alert'))).toContain('already has a pending');
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('REQ-WEB-014 AC1 the pending list shows each invitation with role, inviter and expiry, and marks expired ones', () => {
    renderUsers();
    const table = screen.getByRole('table', { name: 'Pending invitations' });
    const row = within(table).getByRole('row', { name: /new\.person@acme\.example/ });
    expect(text(row)).toContain('Operator');
    expect(text(row)).toContain('Ada Admin');
    expect(row.querySelector(`time[datetime="${IN_A_WEEK}"]`)).not.toBeNull();
    expect(text(row)).not.toContain('Expired');
    const late = within(table).getByRole('row', { name: /late@acme\.example/ });
    expect(text(late)).toContain('Expired');
  });

  it('REQ-WEB-014 AC1 with no pending invitation the list says so', () => {
    renderUsers('ADMIN', []);
    expect(screen.getByText('No pending invitations.')).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Pending invitations' })).toBeNull();
  });

  it('REQ-WEB-014 AC1 resend sends a new link and refreshes the list', async () => {
    answers.ResendInvitation = ({ id }) => ({
      resendInvitation: {
        invitation: { ...PENDING, id, expiresAt: '2027-01-07T12:00:00.000Z' },
        errors: [],
      },
    });
    renderUsers();
    await userEvent.click(
      screen.getByRole('button', { name: 'Resend invitation to new.person@acme.example' }),
    );
    expect(text(await screen.findByText(/A new link was sent/))).toContain(
      'new.person@acme.example',
    );
    expect(ops('ResendInvitation')).toEqual([{ id: 'i1' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-WEB-014 AC1 a refused resend shows the API message and keeps the list', async () => {
    answers.ResendInvitation = () => ({
      resendInvitation: {
        invitation: null,
        errors: [{ field: null, code: 'RATE_LIMITED', message: 'Daily limit reached' }],
      },
    });
    renderUsers();
    await userEvent.click(
      screen.getByRole('button', { name: 'Resend invitation to late@acme.example' }),
    );
    expect(text(await screen.findByRole('alert'))).toContain('Daily limit reached');
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('REQ-WEB-014 AC1 revoke asks for a confirmation naming the email, then revokes and refreshes', async () => {
    answers.RevokeInvitation = ({ id }) => ({ revokeInvitation: { deletedId: id, errors: [] } });
    renderUsers();
    const open = () =>
      userEvent.click(
        screen.getByRole('button', { name: 'Revoke invitation to new.person@acme.example' }),
      );
    await open();
    const dialog = screen.getByRole('dialog', { name: 'Revoke invitation' });
    expect(text(dialog)).toContain('new.person@acme.example');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(ops('RevokeInvitation')).toEqual([]);
    await open();
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke invitation' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ops('RevokeInvitation')).toEqual([{ id: 'i1' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });
});

describe('WP-805 AC2 non-admins', () => {
  it.each(['DEVELOPER', 'OPERATOR', 'VIEWER'] as const)(
    'REQ-WEB-004 AC2 a %s sees neither the invite form nor the pending list',
    (role) => {
      renderUsers(role);
      expect(screen.queryByRole('form', { name: 'Invite a user' })).toBeNull();
      expect(screen.queryByRole('table', { name: 'Pending invitations' })).toBeNull();
      expect(screen.queryByText(/new\.person@acme\.example/)).toBeNull();
    },
  );
});

const notFound = () =>
  new GraphQLRequestError(
    [{ message: 'Invitation not found', extensions: { code: 'NOT_FOUND' } }],
    200,
  );

async function openInvite(token: string) {
  const page = (await invitePage.default({ params: Promise.resolve({ token }) })) as ReactElement;
  return render(page);
}

describe('WP-805 AC4 the invitation page', () => {
  it('REQ-SEC-014 AC4 a signed-in invitee sees the preview, accepts and lands in the tenant', async () => {
    serverQuery.mockResolvedValue({
      invitationPreview: { tenantName: 'Acme Corp', role: 'OPERATOR', expiresAt: IN_A_WEEK },
    });
    answers.AcceptInvitation = () => ({
      acceptInvitation: {
        membership: { role: 'OPERATOR', tenant: { slug: 'acme' } },
        errors: [],
      },
    });
    await openInvite(TOKEN);
    expect(serverQuery).toHaveBeenCalledWith(expect.anything(), { token: TOKEN });
    expect(serverQuery.mock.lastCall?.[2]).toBeUndefined();
    const main = screen.getByRole('main');
    expect(text(main)).toContain('Acme Corp');
    expect(text(main)).toContain('Operator');
    await userEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/t/acme'));
    expect(ops('AcceptInvitation')).toEqual([{ token: TOKEN }]);
    // No tenant is chosen yet: the request carries no tenant header (Q-070).
    expect(headersSent[0]?.['x-spur-tenant']).toBeUndefined();
  });

  it('REQ-SEC-014 AC4 a refused preview shows the one generic message', async () => {
    serverQuery.mockRejectedValue(notFound());
    await openInvite(TOKEN);
    expect(text(screen.getByRole('main'))).toContain(INVITATION_UNAVAILABLE);
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).toBeNull();
  });

  it('REQ-SEC-014 AC4 a malformed token gets the same message without asking the API', async () => {
    for (const token of ['short', `${TOKEN}x`, `${'a'.repeat(42)}%`]) {
      await openInvite(token);
      expect(text(screen.getByRole('main'))).toContain(INVITATION_UNAVAILABLE);
      cleanup();
    }
    expect(serverQuery).not.toHaveBeenCalled();
  });

  it('REQ-SEC-014 AC4 an accept refused by the API shows the same generic message', async () => {
    serverQuery.mockResolvedValue({
      invitationPreview: { tenantName: 'Acme Corp', role: 'VIEWER', expiresAt: IN_A_WEEK },
    });
    answers.AcceptInvitation = () => new Error('Invitation not found');
    await openInvite(TOKEN);
    await userEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    expect(text(await screen.findByRole('alert'))).toContain(INVITATION_UNAVAILABLE);
    expect(text(screen.getByRole('alert'))).not.toContain('not found');
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it('REQ-SEC-014 AC4 other failures are not shown as the generic message', async () => {
    serverQuery.mockRejectedValue(new Error('The Spur API could not be reached'));
    await expect(invitePage.default({ params: Promise.resolve({ token: TOKEN }) })).rejects.toThrow(
      'could not be reached',
    );
  });
});

describe('WP-805 AC5 the token stays on the page', () => {
  it('REQ-SEC-014 AC5 the page title is fixed and the page asks for no referrer', () => {
    expect(invitePage.metadata).toMatchObject({ title: 'Invitation', referrer: 'no-referrer' });
  });

  it('REQ-SEC-014 AC5 accepting writes nothing to the console and calls only the console origin', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    serverQuery.mockResolvedValue({
      invitationPreview: { tenantName: 'Acme Corp', role: 'VIEWER', expiresAt: IN_A_WEEK },
    });
    answers.AcceptInvitation = () => new Error('Invitation not found');
    await openInvite(TOKEN);
    await userEvent.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await screen.findByRole('alert');
    expect(requested).toEqual(['/api/graphql']);
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
    }
    expect(document.title).not.toContain(TOKEN);
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });
});
