// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nameContainsText } from './fixtures/label-in-name';

/** Props for a admin (a JSX `role` literal reads as an ARIA role to the linter). */
const asAdmin = { role: 'ADMIN' as const };

// WP-808 AC1, AC2 and deliverable 3: the admin side of partner-scoped memberships on the users
// screen. Scope editor on members and in the invite form, the "Scoped" badge, and Admin and
// Developer disabled while a scope is set (REQ-SEC-015, CR-090, Q-966, Q-1042).

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/users',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const { UsersScreen } = await import('../src/components/admin/users-screen');
const { TenantProviders } = await import('../src/components/providers');
const { scopeInput, scopeValueOf, EMPTY_SCOPE } = await import(
  '../src/components/admin/scope-editor'
);

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

const RETAILCO = { id: 'p-retail', code: 'RETAILCO', name: 'RetailCo' };
const BIGBOX = { id: 'p-bigbox', code: 'BIGBOX', name: 'BigBox' };
const TRADING = { id: 'g-trading', code: 'TRADING', name: 'Trading partners' };
const ADA = { id: 'u1', email: 'ada@acme.example', name: 'Ada Admin' };
const VERA = { id: 'u2', email: 'vera@acme.example', name: 'Vera Viewer' };
const DEV = { id: 'u3', email: 'dev@acme.example', name: 'Dee Developer' };
const SCOPE = { partners: [RETAILCO], partnerGroups: [TRADING] };

type Member = {
  role: 'ADMIN' | 'DEVELOPER' | 'OPERATOR' | 'VIEWER';
  user: typeof ADA;
  scope: typeof SCOPE | null;
};

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  calls = [];
  answers = {
    ConfigMemberPicker: () => ({
      partners: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: [{ node: RETAILCO }, { node: BIGBOX }],
      },
    }),
    SetMemberScope: ({ userId }) => ({
      setMemberScope: { membership: { role: 'VIEWER', user: { id: userId } }, errors: [] },
    }),
    InviteUser: ({ email, role }) => ({
      inviteUser: { membership: { role, user: { id: 'u9', email } }, errors: [] },
    }),
  };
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

/**
 * SC 2.5.3 Label in Name for every button with an `aria-label`. axe's
 * `label-content-name-mismatch` needs layout, so in happy-dom it only reports "incomplete".
 */
function expectLabelInName(root: HTMLElement) {
  for (const button of root.querySelectorAll('button[aria-label]')) {
    const name = button.getAttribute('aria-label') ?? '';
    expect(nameContainsText(name, button.textContent ?? ''), name).toBe(true);
  }
}

const ops = (op: string) => calls.filter((c) => c.operationName === op).map((c) => c.variables);
const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ');

function renderUsers(members: Member[], invitations: never[] = []) {
  return render(
    <TenantProviders tenant="acme" {...asAdmin}>
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={invitations}
        groups={[TRADING]}
        now="2026-12-30T12:00:00.000Z"
      />
    </TenantProviders>,
  );
}

const memberRow = (name: RegExp) =>
  within(screen.getByRole('table', { name: 'Members' })).getByRole('row', { name });

describe('WP-808 AC1 scope on a member', () => {
  it('REQ-SEC-015 WP-808 AC1 an admin sets a scope on a viewer with setMemberScope and sees it in the list', async () => {
    const vera: Member = { role: 'VIEWER', user: VERA, scope: null };
    const { unmount } = renderUsers([{ role: 'ADMIN', user: ADA, scope: null }, vera]);
    expect(text(memberRow(/Vera Viewer/))).toContain('Whole tenant');
    expect(within(memberRow(/Vera Viewer/)).queryByText('Scoped')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Scope for Vera Viewer' });
    await userEvent.type(within(dialog).getByLabelText('Search partners'), 'co');
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Add partner RetailCo (RETAILCO)' }),
    );
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'Trading partners (TRADING)' }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save scope' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(ops('SetMemberScope')).toEqual([
      { userId: 'u2', scope: { partnerIds: ['p-retail'], partnerGroupIds: ['g-trading'] } },
    ]);
    expect(ops('ConfigMemberPicker').at(-1)).toEqual({ search: 'co' });
    unmount();

    // The page re-renders with the stored scope: the row carries the badge and the names.
    renderUsers([
      { role: 'ADMIN', user: ADA, scope: null },
      { ...vera, scope: SCOPE },
    ]);
    const row = memberRow(/Vera Viewer/);
    expect(within(row).getByText('Scoped')).toBeTruthy();
    expect(text(row)).toContain('RetailCo (RETAILCO), group Trading partners (TRADING)');
  });

  it('REQ-SEC-015 WP-808 AC1 clearing the scope sends a null scope and the badge goes', async () => {
    const vera: Member = { role: 'VIEWER', user: VERA, scope: SCOPE };
    const { unmount } = renderUsers([vera]);
    await userEvent.click(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Scope for Vera Viewer' });
    expect(within(dialog).getByText('RetailCo (RETAILCO)')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Clear scope' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(ops('SetMemberScope')).toEqual([{ userId: 'u2', scope: null }]);
    unmount();
    renderUsers([{ ...vera, scope: null }]);
    expect(within(memberRow(/Vera Viewer/)).queryByText('Scoped')).toBeNull();
    expect(text(memberRow(/Vera Viewer/))).toContain('Whole tenant');
  });

  it('REQ-SEC-015 WP-808 AC1 removing every partner and group and saving also clears the scope', async () => {
    renderUsers([
      { role: 'OPERATOR', user: VERA, scope: { partners: [RETAILCO], partnerGroups: [] } },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Remove partner RetailCo (RETAILCO)' }),
    );
    expect(within(dialog).getByText('No partners chosen.')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save scope' }));
    await waitFor(() => expect(ops('SetMemberScope')).toEqual([{ userId: 'u2', scope: null }]));
  });

  it('REQ-SEC-015 WP-808 AC1 a refused scope stays in the dialog with the message', async () => {
    answers.SetMemberScope = () => ({
      setMemberScope: {
        membership: null,
        errors: [{ field: ['scope'], code: 'CONFIG_INVALID', message: 'Too many partners' }],
      },
    });
    renderUsers([{ role: 'VIEWER', user: VERA, scope: SCOPE }]);
    await userEvent.click(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save scope' }));
    expect(text(await within(dialog).findByRole('alert'))).toContain('Too many partners');
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('Q-966 WP-808 AC1 Admins and Developers have no scope action', () => {
    renderUsers([
      { role: 'ADMIN', user: ADA, scope: null },
      { role: 'DEVELOPER', user: DEV, scope: null },
      { role: 'VIEWER', user: VERA, scope: null },
    ]);
    expect(screen.queryByRole('button', { name: 'Edit scope for Ada Admin' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit scope for Dee Developer' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' })).toBeTruthy();
  });

  it('Q-1042 WP-808 a pending invitation with a scope shows the badge', () => {
    const invitation = {
      id: 'i1',
      email: 'scoped@acme.example',
      role: 'OPERATOR' as const,
      createdAt: '2026-12-30T12:00:00.000Z',
      expiresAt: '2027-01-06T12:00:00.000Z',
      invitedBy: null,
      scope: { partners: [RETAILCO], partnerGroups: [] },
    };
    renderUsers([{ role: 'ADMIN', user: ADA, scope: null }], [invitation as never]);
    const pending = screen.getByRole('table', { name: 'Pending invitations' });
    const row = within(pending).getByRole('row', { name: /scoped@acme.example/ });
    expect(within(row).getByText('Scoped')).toBeTruthy();
    expect(text(row)).toContain('RetailCo (RETAILCO)');
  });
});

describe('WP-808 AC2 role picker while a scope is set', () => {
  it('REQ-SEC-015 WP-808 AC2 a scoped member cannot be given Admin or Developer', () => {
    renderUsers([{ role: 'VIEWER', user: VERA, scope: SCOPE }]);
    const select = screen.getByLabelText('New role for Vera Viewer') as HTMLSelectElement;
    const option = (v: string) =>
      [...select.options].find((o) => o.value === v) as HTMLOptionElement;
    expect(option('ADMIN').disabled).toBe(true);
    expect(option('DEVELOPER').disabled).toBe(true);
    expect(option('OPERATOR').disabled).toBe(false);
    expect(option('VIEWER').disabled).toBe(false);
  });

  it('REQ-SEC-015 WP-808 AC2 an unscoped member can be given any role', () => {
    renderUsers([{ role: 'VIEWER', user: VERA, scope: null }]);
    const select = screen.getByLabelText('New role for Vera Viewer') as HTMLSelectElement;
    expect([...select.options].every((o) => !o.disabled)).toBe(true);
  });

  it('REQ-SEC-015 WP-808 AC2 the invite form disables Admin and Developer once a partner is chosen, and sends the scope', async () => {
    renderUsers([{ role: 'ADMIN', user: ADA, scope: null }]);
    const form = screen.getByRole('form', { name: 'Invite a user' });
    const role = within(form).getByLabelText('Role') as HTMLSelectElement;
    const option = (v: string) => [...role.options].find((o) => o.value === v) as HTMLOptionElement;
    expect(option('ADMIN').disabled).toBe(false);
    await userEvent.selectOptions(role, 'OPERATOR');
    await userEvent.type(within(form).getByLabelText('Search partners'), 'retail');
    await userEvent.click(
      await within(form).findByRole('button', { name: 'Add partner RetailCo (RETAILCO)' }),
    );
    expect(option('ADMIN').disabled).toBe(true);
    expect(option('DEVELOPER').disabled).toBe(true);
    await userEvent.type(within(form).getByLabelText('Email'), 'ops@acme.example');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    await within(form).findByRole('status');
    expect(ops('InviteUser')).toEqual([
      {
        email: 'ops@acme.example',
        role: 'OPERATOR',
        scope: { partnerIds: ['p-retail'], partnerGroupIds: [] },
      },
    ]);
  });

  it('Q-1042 WP-808 an invite without a scope sends no scope argument', async () => {
    renderUsers([{ role: 'ADMIN', user: ADA, scope: null }]);
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Email'), 'all@acme.example');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    await within(form).findByRole('status');
    expect(ops('InviteUser')).toEqual([{ email: 'all@acme.example', role: 'VIEWER' }]);
  });

  it('Q-966 WP-808 AC2 choosing Admin in the invite form hides the scope editor with the note', async () => {
    renderUsers([{ role: 'ADMIN', user: ADA, scope: null }]);
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.selectOptions(within(form).getByLabelText('Role'), 'ADMIN');
    expect(within(form).queryByLabelText('Search partners')).toBeNull();
    expect(text(form)).toContain('Admins cover the whole tenant.');
    expect(text(form)).toContain('Scoped members cannot hold Admin or Developer.');
  });
});

describe('WP-808 deliverable 3 the note on the scope editor', () => {
  it('REQ-WEB-007 WP-808 axe finds no violation in the invite form with partner results, or the scope dialog', async () => {
    renderUsers([{ role: 'VIEWER', user: VERA, scope: SCOPE }]);
    const options = {
      runOnly: {
        type: 'tag' as const,
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      },
      rules: {
        // happy-dom has no layout, so contrast is checked by the Playwright axe run.
        'color-contrast': { enabled: false },
        // SC 2.5.3 Label in Name: experimental in axe, so off unless asked for.
        'label-content-name-mismatch': { enabled: true },
      },
    };
    const describe = (r: axe.AxeResults) =>
      r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`);
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Search partners'), 'co');
    await within(form).findByRole('button', { name: 'Add partner RetailCo (RETAILCO)' });
    expect(describe(await axe.run(form, options))).toEqual([]);
    expectLabelInName(form);
    await userEvent.click(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Search partners'), 'big');
    await within(dialog).findByRole('button', { name: 'Add partner BigBox (BIGBOX)' });
    expect(describe(await axe.run(dialog, options))).toEqual([]);
    expectLabelInName(dialog);
  });

  it('WP-808 a successful invite clears the partner search', async () => {
    renderUsers([{ role: 'ADMIN', user: ADA, scope: null }]);
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Search partners'), 'retail');
    await userEvent.click(
      await within(form).findByRole('button', { name: 'Add partner RetailCo (RETAILCO)' }),
    );
    await userEvent.type(within(form).getByLabelText('Email'), 'ops@acme.example');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    await within(form).findByRole('status');
    expect((within(form).getByLabelText('Search partners') as HTMLInputElement).value).toBe('');
    expect(within(form).getByText('No partners chosen.')).toBeTruthy();
  });

  it('REQ-SEC-015 WP-808 the scope editor says scoped members cannot hold Admin or Developer', async () => {
    renderUsers([{ role: 'VIEWER', user: VERA, scope: null }]);
    const form = screen.getByRole('form', { name: 'Invite a user' });
    const editor = within(form).getByRole('group', { name: 'Partner scope' });
    expect(text(editor)).toContain('Scoped members cannot hold Admin or Developer.');
    expect(text(editor)).toContain('Leave empty for the whole tenant.');
    await userEvent.click(screen.getByRole('button', { name: 'Edit scope for Vera Viewer' }));
    const dialog = await screen.findByRole('dialog');
    expect(text(dialog)).toContain('Scoped members cannot hold Admin or Developer.');
  });

  it('REQ-SEC-015 WP-808 the group filter narrows the groups and the partner search reports failures', async () => {
    answers.ConfigMemberPicker = () => {
      throw new Error('down');
    };
    render(
      <TenantProviders tenant="acme" {...asAdmin}>
        <UsersScreen
          members={[]}
          pageInfo={{ hasNextPage: false }}
          invitations={[]}
          groups={[TRADING, { id: 'g2', code: 'CARRIERS', name: 'Carriers' }]}
          now="2026-12-30T12:00:00.000Z"
        />
      </TenantProviders>,
    );
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Filter groups'), 'carr');
    expect(within(form).queryByRole('checkbox', { name: /Trading/ })).toBeNull();
    expect(within(form).getByRole('checkbox', { name: 'Carriers (CARRIERS)' })).toBeTruthy();
    await userEvent.type(within(form).getByLabelText('Search partners'), 'x');
    expect(await within(form).findByText('Partners could not be loaded.')).toBeTruthy();
  });

  it('REQ-SEC-015 WP-808 scope values map to the mutation argument', () => {
    expect(scopeInput(EMPTY_SCOPE)).toBeNull();
    expect(scopeInput(scopeValueOf(SCOPE))).toEqual({
      partnerIds: ['p-retail'],
      partnerGroupIds: ['g-trading'],
    });
    expect(scopeValueOf(null)).toEqual(EMPTY_SCOPE);
  });
});
