// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Component tests with mocked GraphQL for the WP-512 admin screens (AC1 to AC5).

const nav = vi.hoisted(() => ({ search: '', push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/audit',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { UsersScreen } = await import('../src/components/admin/users-screen');
const { ApiKeysScreen } = await import('../src/components/admin/api-keys-screen');
const { BundlesScreen, IMPORT_POLL_MS } = await import('../src/components/admin/bundles-screen');
const { AuditScreen } = await import('../src/components/admin/audit-screen');
const { TenantProviders } = await import('../src/components/providers');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let puts: { url: string; body: unknown }[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};

const ADMIN_ROLE: Role = 'ADMIN';
const SECRET = 'spur_s3cr3t-value-shown-once';
const ADA = { id: 'u1', email: 'ada@acme.example', name: 'Ada Admin' };
const OTTO = { id: 'u2', email: 'otto@acme.example', name: null };

beforeEach(() => {
  nav.search = '';
  nav.push.mockReset();
  nav.refresh.mockReset();
  calls = [];
  puts = [];
  answers = {};
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method?: string; body: unknown }) => {
      if (url !== '/api/graphql') {
        puts.push({ url, body: init.body });
        return new Response('', { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as Call;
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

/** The admin screens for an admin of acme; `client` replaces the providers' query client. */
function renderAdmin(ui: ReactNode, client?: QueryClient) {
  return render(
    <TenantProviders tenant="acme" role={ADMIN_ROLE}>
      {client ? <QueryClientProvider client={client}>{ui}</QueryClientProvider> : ui}
    </TenantProviders>,
  );
}

/** Text content with whitespace collapsed, as a reader hears it. */
const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ');
const has = (el: Element | null | undefined, expected: string | RegExp) =>
  typeof expected === 'string'
    ? expect(text(el)).toContain(expected)
    : expect(text(el)).toMatch(expected);

const ops = (op: string) => calls.filter((c) => c.operationName === op).map((c) => c.variables);

describe('AC1 users', () => {
  const members = [
    { role: 'ADMIN' as const, user: ADA, scope: null },
    { role: 'OPERATOR' as const, user: OTTO, scope: null },
  ];

  it('REQ-WEB-005 AC1 lists members with their role and pages on the server', async () => {
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: true, endCursor: 'c1' }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    const table = screen.getByRole('table', { name: 'Members' });
    has(within(table).getByRole('row', { name: /Ada Admin/ }), 'Admin');
    has(within(table).getByRole('row', { name: /otto@acme.example/ }), 'Operator');
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(nav.push).toHaveBeenCalledWith('/t/acme/admin/audit?after=c1');
  });

  it('CR-089 AC1 inviting a user who has signed in once adds the membership', async () => {
    answers.InviteUser = ({ email, role }) => ({
      inviteUser: { membership: { role, user: { id: 'u2', email } }, errors: [] },
    });
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Email'), 'otto@acme.example');
    await userEvent.selectOptions(within(form).getByLabelText('Role'), 'DEVELOPER');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    has(await screen.findByRole('status'), 'otto@acme.example is now Developer');
    expect(ops('InviteUser')).toEqual([{ email: 'otto@acme.example', role: 'DEVELOPER' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('WP-805 AC1 an invite refused on the email marks the field with the message', async () => {
    answers.InviteUser = () => ({
      inviteUser: {
        membership: null,
        invitation: null,
        errors: [
          {
            field: ['email'],
            code: 'CONFLICT',
            message: 'Several users have this email; ask an operator to resolve it',
          },
        ],
      },
    });
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    const form = screen.getByRole('form', { name: 'Invite a user' });
    await userEvent.type(within(form).getByLabelText('Email'), 'nobody@acme.example');
    await userEvent.click(within(form).getByRole('button', { name: 'Invite' }));
    has(
      await within(form).findByRole('alert'),
      'Several users have this email; ask an operator to resolve it',
    );
    expect(within(form).getByLabelText('Email').getAttribute('aria-invalid')).toBe('true');
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('Q-072 AC1 an empty email is caught before the API', async () => {
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Invite' }));
    has(await screen.findByRole('alert'), 'Enter an email address');
    expect(ops('InviteUser')).toEqual([]);
  });

  it('REQ-SEC-008 AC1 changing a role calls setRole only after the confirmation', async () => {
    answers.SetRole = ({ userId, role }) => ({
      setRole: { membership: { role, user: { id: userId } }, errors: [] },
    });
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    const change = screen.getByRole('button', { name: 'Change role for otto@acme.example' });
    expect(change.hasAttribute('disabled')).toBe(true);
    await userEvent.selectOptions(
      screen.getByLabelText('New role for otto@acme.example'),
      'VIEWER',
    );
    await userEvent.click(change);
    const dialog = screen.getByRole('dialog', { name: 'Change role for otto@acme.example' });
    has(dialog, 'otto@acme.example is Operator');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(ops('SetRole')).toEqual([]);
    await userEvent.selectOptions(
      screen.getByLabelText('New role for otto@acme.example'),
      'VIEWER',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Change role for otto@acme.example' }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Change to Viewer' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ops('SetRole')).toEqual([{ userId: 'u2', role: 'VIEWER' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-SEC-008 AC1 a refused role change stays in the dialog with the message', async () => {
    answers.SetRole = () => null; // a GraphQL error: no data
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText('New role for Ada Admin'), 'VIEWER');
    await userEvent.click(screen.getByRole('button', { name: 'Change role for Ada Admin' }));
    await userEvent.click(screen.getByRole('button', { name: 'Change to Viewer' }));
    has(await within(screen.getByRole('dialog')).findByRole('alert'), /GraphQL request failed/);
  });
});

describe('WP-803 AC5 remove member', () => {
  const members = [
    { role: 'ADMIN' as const, user: ADA, scope: null },
    { role: 'OPERATOR' as const, user: OTTO, scope: null },
  ];
  const removeButtons = () => screen.queryAllByRole('button', { name: /^Remove / });

  it('WP-803 AC5 REQ-WEB-014 removing a member asks for a confirmation naming them, then calls removeMember', async () => {
    answers.RemoveMember = ({ userId }) => ({ removeMember: { deletedId: userId, errors: [] } });
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove otto@acme.example' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove otto@acme.example' });
    has(dialog, 'Remove otto@acme.example from this tenant?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(ops('RemoveMember')).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Remove otto@acme.example' }));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove member' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ops('RemoveMember')).toEqual([{ userId: 'u2' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('WP-803 AC5 REQ-WEB-004 the remove action is hidden for the last admin', () => {
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    expect(removeButtons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Remove otto@acme.example',
    ]);
  });

  it('WP-803 AC5 with two admins each may be removed', () => {
    const two = [
      ...members,
      {
        role: 'ADMIN' as const,
        user: { ...OTTO, id: 'u3', email: 'eve@acme.example' },
        scope: null,
      },
    ];
    renderAdmin(
      <UsersScreen
        members={two}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    expect(removeButtons()).toHaveLength(3);
  });

  it.each(['DEVELOPER', 'OPERATOR', 'VIEWER'] as const)(
    'WP-803 AC5 REQ-WEB-004 the remove action is hidden for a %s',
    (role) => {
      render(
        <TenantProviders tenant="acme" role={role}>
          <UsersScreen
            members={members}
            pageInfo={{ hasNextPage: false }}
            invitations={[]}
            now="2026-12-30T12:00:00.000Z"
          />
        </TenantProviders>,
      );
      expect(removeButtons()).toEqual([]);
    },
  );

  it('WP-803 AC2 a refused removal stays in the dialog with the message', async () => {
    answers.RemoveMember = () => ({
      removeMember: {
        deletedId: null,
        errors: [
          {
            field: ['userId'],
            code: 'CONFIG_INVALID',
            message: 'A tenant must keep at least one admin',
          },
        ],
      },
    });
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove otto@acme.example' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove member' }));
    has(
      await within(screen.getByRole('dialog')).findByRole('alert'),
      'A tenant must keep at least one admin',
    );
    expect(nav.refresh).not.toHaveBeenCalled();
  });
});

describe('WP-841 AC6 AC7 remove and role dialogs', () => {
  const PAT = { id: 'u4', email: 'pat@acme.example', name: '' };
  const members = [
    { role: 'ADMIN' as const, user: ADA, scope: null },
    { role: 'OPERATOR' as const, user: PAT, scope: null },
  ];
  const description = (dialog: HTMLElement) =>
    text(document.getElementById(dialog.getAttribute('aria-describedby') ?? ''));

  it("WP-841 AC6 REQ-WEB-014 the remove confirmation says the member's API keys are revoked", async () => {
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove pat@acme.example' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove pat@acme.example' });
    expect(description(dialog)).toMatch(/API keys they created in this tenant are revoked/);
    expect(description(dialog)).not.toMatch(/stop working/);
  });

  it('WP-841 AC7 a member with an empty name is named by email in the remove dialog', async () => {
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove pat@acme.example' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove pat@acme.example' });
    expect(description(dialog)).toMatch(/^Remove pat@acme\.example from this tenant\?/);
  });

  it('WP-841 AC7 a member with an empty name is named by email in the role-change dialog', async () => {
    renderAdmin(
      <UsersScreen
        members={members}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText('New role for pat@acme.example'), 'VIEWER');
    await userEvent.click(screen.getByRole('button', { name: 'Change role for pat@acme.example' }));
    const dialog = screen.getByRole('dialog', { name: 'Change role for pat@acme.example' });
    expect(description(dialog)).toMatch(/^pat@acme\.example is Operator\./);
  });

  it('WP-841 AC7 a member with a name is still named by name in both dialogs', async () => {
    const two = [...members, { role: 'ADMIN' as const, user: { ...ADA, id: 'u5' }, scope: null }];
    renderAdmin(
      <UsersScreen
        members={two}
        pageInfo={{ hasNextPage: false }}
        invitations={[]}
        now="2026-12-30T12:00:00.000Z"
      />,
    );
    const [remove] = screen.getAllByRole('button', { name: 'Remove Ada Admin' });
    await userEvent.click(remove as HTMLElement);
    let dialog = screen.getByRole('dialog', { name: 'Remove Ada Admin' });
    expect(description(dialog)).toMatch(/^Remove Ada Admin from this tenant\?/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    const [select] = screen.getAllByLabelText('New role for Ada Admin');
    await userEvent.selectOptions(select as HTMLElement, 'VIEWER');
    const [change] = screen.getAllByRole('button', { name: 'Change role for Ada Admin' });
    await userEvent.click(change as HTMLElement);
    dialog = screen.getByRole('dialog', { name: 'Change role for Ada Admin' });
    expect(description(dialog)).toMatch(/^Ada Admin is Admin\./);
  });
});

describe('AC2 API keys', () => {
  const keys = [
    {
      id: 'k1',
      name: 'CI deploy',
      scopes: ['admin'],
      lastUsedAt: '2026-12-21T11:00:00.000Z',
      revokedAt: null,
      createdBy: ADA,
    },
    {
      id: 'k0',
      name: 'Old key',
      scopes: ['viewer'],
      lastUsedAt: null,
      revokedAt: '2026-12-20T11:00:00.000Z',
      createdBy: null,
    },
  ];

  it('REQ-WEB-008 AC2 lists name, scopes, creator, last used and revoked state', () => {
    renderAdmin(<ApiKeysScreen keys={keys} />);
    const table = screen.getByRole('table', { name: 'API keys' });
    const ci = within(table).getByRole('row', { name: /CI deploy/ });
    has(ci, 'admin');
    has(ci, 'Ada Admin');
    has(ci, 'Active');
    expect(within(ci).getByRole('button', { name: 'Revoke CI deploy' })).toBeTruthy();
    const old = within(table).getByRole('row', { name: /Old key/ });
    has(old, 'Never');
    has(old, 'Revoked');
    expect(within(old).queryByRole('button', { name: /Revoke/ })).toBeNull();
    expect(
      within(old)
        .getByText(/Revoked/)
        .querySelector('time')
        ?.hasAttribute('title'),
    ).toBe(true);
  });

  it('REQ-SEC-005 AC2 api key secret shown once and gone from DOM, cache and storage', async () => {
    answers.CreateApiKey = ({ name }) => ({
      createApiKey: { apiKey: { id: 'k2', name }, secret: SECRET, errors: [] },
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const client = new QueryClient();
    renderAdmin(<ApiKeysScreen keys={keys} />, client);
    await userEvent.click(screen.getByRole('button', { name: 'Create API key' }));
    const form = screen.getByRole('form', { name: 'Create API key' });
    await userEvent.type(within(form).getByLabelText('Name'), 'Deploy bot');
    await userEvent.click(within(form).getByLabelText('Developer'));
    await userEvent.click(within(form).getByRole('button', { name: 'Create key' }));
    const dialog = await screen.findByRole('dialog', { name: 'API key Deploy bot created' });
    expect(ops('CreateApiKey')).toEqual([{ name: 'Deploy bot', scopes: ['developer'] }]);
    expect(within(dialog).getByLabelText('Secret') as HTMLInputElement).toHaveProperty(
      'value',
      SECRET,
    );
    has(dialog, 'It will not be shown again');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy secret' }));
    expect(writeText).toHaveBeenCalledWith(SECRET);
    has(within(dialog).getByRole('status'), 'Copied');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.documentElement.outerHTML).not.toContain(SECRET);
    for (const input of document.querySelectorAll('input')) expect(input.value).not.toBe(SECRET);
    const cached = JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.data),
    ]);
    expect(cached).not.toContain(SECRET);
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-SEC-005 AC2 closing the secret dialog with Escape also discards the secret', async () => {
    answers.CreateApiKey = ({ name }) => ({
      createApiKey: { apiKey: { id: 'k2', name }, secret: SECRET, errors: [] },
    });
    renderAdmin(<ApiKeysScreen keys={keys} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create API key' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Bot');
    await userEvent.click(screen.getByLabelText('Viewer'));
    await userEvent.click(screen.getByRole('button', { name: 'Create key' }));
    await screen.findByRole('dialog', { name: 'API key Bot created' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.documentElement.outerHTML).not.toContain(SECRET);
  });

  it('REQ-SEC-005 AC2 create checks name and scopes and shows API errors', async () => {
    answers.CreateApiKey = () => ({
      createApiKey: {
        apiKey: null,
        secret: null,
        errors: [
          {
            field: ['scopes'],
            code: 'CONFIG_INVALID',
            message: 'A scope must not be above your own role',
          },
        ],
      },
    });
    renderAdmin(<ApiKeysScreen keys={keys} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create API key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create key' }));
    expect(screen.getByText('Enter a name')).toBeTruthy();
    expect(screen.getByText('Choose at least one scope')).toBeTruthy();
    expect(ops('CreateApiKey')).toEqual([]);
    await userEvent.type(screen.getByLabelText('Name'), 'Bot');
    await userEvent.click(screen.getByLabelText('Admin'));
    await userEvent.click(screen.getByRole('button', { name: 'Create key' }));
    expect(await screen.findByText('A scope must not be above your own role')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /created/ })).toBeNull();
  });

  it('REQ-SEC-005 AC2 revoke asks for confirmation, then revokes the key', async () => {
    answers.RevokeApiKey = ({ id }) => ({ revokeApiKey: { deletedId: id, errors: [] } });
    renderAdmin(<ApiKeysScreen keys={keys} />);
    await userEvent.click(screen.getByRole('button', { name: 'Revoke CI deploy' }));
    const dialog = screen.getByRole('dialog', { name: 'Revoke API key CI deploy' });
    expect(ops('RevokeApiKey')).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke key' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ops('RevokeApiKey')).toEqual([{ id: 'k1' }]);
    expect(nav.refresh).toHaveBeenCalled();
  });
});

describe('AC3 and AC4 config bundles', () => {
  const bundles = [
    {
      id: 'b1',
      version: 1,
      sourceEnv: 'local',
      createdAt: '2026-12-21T05:00:00.000Z',
      createdBy: ADA,
    },
  ];
  const diff = (hash: string) => ({
    previewConfigImport: {
      diffHash: hash,
      changes: [
        {
          entityType: 'partner',
          code: 'ACME',
          action: 'UPDATE',
          before: { name: 'Old' },
          after: { name: 'New' },
        },
        {
          entityType: 'partner',
          code: 'NEW',
          action: 'CREATE',
          before: null,
          after: { code: 'NEW' },
        },
        {
          entityType: 'route',
          code: 'R-OLD',
          action: 'DELETE',
          before: { code: 'R-OLD' },
          after: null,
        },
      ],
    },
  });
  const upload = () => ({
    createUpload: {
      uploadKey: 'stage/config_bundle/k1',
      url: 'https://s3.test/put',
      headers: { 'x-amz-acl': 'private' },
    },
  });

  async function uploadBundle() {
    const file = new File(['PK-zip-bytes'], 'bundle.zip', { type: 'application/zip' });
    await userEvent.upload(screen.getByLabelText('Bundle file'), file);
    await userEvent.click(screen.getByRole('button', { name: 'Upload and preview' }));
    return screen.findByRole('region', { name: 'Preview of bundle.zip' });
  }

  it('REQ-API-005 AC3 lists bundles with version, source, creator, time and a download link', () => {
    renderAdmin(<BundlesScreen bundles={bundles} />);
    const row = within(screen.getByRole('table', { name: 'Config bundles' })).getByRole('row', {
      name: /local/,
    });
    has(row, 'Ada Admin');
    expect(row.querySelector('time')).not.toBeNull();
    expect(within(row).getByRole('link', { name: 'Download version 1' }).getAttribute('href')).toBe(
      '/t/acme/admin/bundles/b1/download',
    );
  });

  it('REQ-API-009 AC3 export with all calls exportConfig with all and refreshes the list', async () => {
    answers.ExportConfig = () => ({
      exportConfig: { bundle: { id: 'b2', version: 2 }, errors: [] },
    });
    renderAdmin(<BundlesScreen bundles={bundles} />);
    await userEvent.click(screen.getByRole('button', { name: 'Export bundle' }));
    expect(await screen.findByText('Exported bundle version 2')).toBeTruthy();
    expect(ops('ExportConfig')).toEqual([{ scope: { all: true } }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-API-009 AC3 export with chosen entities sends exactly that scope', async () => {
    answers.BundleScopeOptions = () => ({
      partners: {
        edges: [{ node: { id: 'p1', code: 'GLOBEX' } }, { node: { id: 'p2', code: 'INITECH' } }],
      },
      channels: [{ id: 'c1', code: 'SFTP-IN' }],
      routes: [{ id: 'r1', code: 'ORDERS-IN' }],
      translationRules: [
        {
          id: 't1',
          fromEditype: 'EDIFACT',
          fromMessageType: 'ORDERS',
          alt: '',
          priority: 0,
          mapping: { code: 'ORDERS-850' },
        },
      ],
      grammars: [{ id: 'g1', editype: 'EDIFACT', messageType: 'ORDERS', version: 2 }],
      mappings: [{ id: 'm1', code: 'ORDERS-850' }],
      codeLists: [],
    });
    answers.ExportConfig = () => ({
      exportConfig: { bundle: { id: 'b2', version: 2 }, errors: [] },
    });
    renderAdmin(<BundlesScreen bundles={bundles} />);
    await userEvent.click(screen.getByLabelText('Chosen entities'));
    await userEvent.click(screen.getByRole('button', { name: 'Export bundle' }));
    expect(
      await screen.findByText('Choose everything or at least one entity to export'),
    ).toBeTruthy();
    const partners = await screen.findByRole('group', { name: 'Partners' });
    await userEvent.click(within(partners).getByLabelText('GLOBEX'));
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Translation rules' })).getByLabelText(
        'EDIFACT ORDERS → ORDERS-850 (priority 0)',
      ),
    );
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Grammars' })).getByLabelText('EDIFACT ORDERS v2'),
    );
    expect(
      within(screen.getByRole('group', { name: 'Code lists' })).getByText('None'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Export bundle' }));
    await screen.findByText('Exported bundle version 2');
    expect(ops('ExportConfig')).toEqual([
      { scope: { partnerIds: ['p1'], ruleIds: ['t1'], grammarIds: ['g1'] } },
    ]);
  });

  it('REQ-API-009 AC3 export errors are shown', async () => {
    answers.ExportConfig = () => ({
      exportConfig: {
        bundle: null,
        errors: [{ field: ['scope', 'partnerIds'], code: 'NOT_FOUND', message: 'Not found: p9' }],
      },
    });
    renderAdmin(<BundlesScreen bundles={bundles} />);
    await userEvent.click(screen.getByRole('button', { name: 'Export bundle' }));
    expect(await screen.findByText('Not found: p9')).toBeTruthy();
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('REQ-API-005 REQ-API-009 AC4 upload shows the preview diff grouped by entity type', async () => {
    answers.CreateBundleUpload = upload;
    answers.PreviewConfigImport = () => diff('hash-1');
    renderAdmin(<BundlesScreen bundles={bundles} />);
    const preview = await uploadBundle();
    expect(ops('CreateBundleUpload')).toEqual([{ filename: 'bundle.zip' }]);
    expect(puts).toEqual([{ url: 'https://s3.test/put', body: expect.any(File) }]);
    expect(ops('PreviewConfigImport')).toEqual([{ uploadKey: 'stage/config_bundle/k1' }]);
    has(preview, '3 changes in 2 entity types');
    const partner = within(preview).getByRole('region', { name: 'Partner' });
    has(within(partner).getByRole('heading'), 'Partner: 1 create, 1 update, 0 delete');
    has(
      within(preview).getByRole('region', { name: 'Route' }),
      'Route: 0 create, 0 update, 1 delete',
    );
    const change = within(partner).getByRole('region', { name: 'ACME before and after' });
    has(change, 'Removed: - "name": "Old"');
    has(change, 'Added: + "name": "New"');
    expect(within(partner).getByText('Update ACME')).toBeTruthy();
  });

  it('REQ-API-009 AC4 apply sends the previewed diffHash and polls the run until it ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    answers.CreateBundleUpload = upload;
    answers.PreviewConfigImport = () => diff('hash-1');
    answers.ApplyConfigImport = () => ({
      applyConfigImport: {
        run: { id: 'run-1', status: 'RUNNING', counts: { pending: 3, ok: 0, error: 0 } },
        errors: [],
      },
    });
    let checks = 0;
    answers.RunStatus = ({ id }) => {
      checks += 1;
      return {
        run:
          checks < 2
            ? {
                id,
                trigger: 'MANUAL',
                status: 'RUNNING',
                endedAt: null,
                counts: { pending: 3, ok: 0, error: 0 },
              }
            : {
                id,
                trigger: 'MANUAL',
                status: 'OK',
                endedAt: '2026-12-21T10:00:00Z',
                counts: { pending: 0, ok: 3, error: 0 },
              },
      };
    };
    renderAdmin(<BundlesScreen bundles={bundles} />);
    const file = new File(['zip'], 'bundle.zip');
    await user.upload(screen.getByLabelText('Bundle file'), file);
    await user.click(screen.getByRole('button', { name: 'Upload and preview' }));
    await screen.findByRole('region', { name: 'Preview of bundle.zip' });
    await user.click(screen.getByRole('button', { name: 'Apply this diff' }));
    expect(ops('ApplyConfigImport')).toEqual([
      { uploadKey: 'stage/config_bundle/k1', expectedDiffHash: 'hash-1' },
    ]);
    expect(await screen.findByText('Import run run-1 is RUNNING')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(IMPORT_POLL_MS * 3);
    expect(await screen.findByText('Import run run-1 ended OK: 3 applied, 0 failed')).toBeTruthy();
    expect(ops('RunStatus')).toEqual([{ id: 'run-1' }, { id: 'run-1' }]);
    expect(screen.queryByRole('region', { name: 'Preview of bundle.zip' })).toBeNull();
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-API-009 AC4 a stale-hash UserError asks for a new preview, then applies the new hash', async () => {
    answers.CreateBundleUpload = upload;
    let previews = 0;
    answers.PreviewConfigImport = () => diff(`hash-${++previews}`);
    answers.ApplyConfigImport = ({ expectedDiffHash }) => ({
      applyConfigImport:
        expectedDiffHash === 'hash-1'
          ? {
              run: null,
              errors: [
                {
                  field: ['expectedDiffHash'],
                  code: 'CONFLICT',
                  message: 'The configuration changed since the preview; preview again',
                },
              ],
            }
          : {
              run: { id: 'run-2', status: 'OK', counts: { pending: 0, ok: 3, error: 0 } },
              errors: [],
            },
    });
    answers.RunStatus = ({ id }) => ({
      run: {
        id,
        trigger: 'MANUAL',
        status: 'OK',
        endedAt: '2026-12-21T10:00:00Z',
        counts: { pending: 0, ok: 3, error: 0 },
      },
    });
    renderAdmin(<BundlesScreen bundles={bundles} />);
    await uploadBundle();
    await userEvent.click(screen.getByRole('button', { name: 'Apply this diff' }));
    const alert = await screen.findByRole('alert');
    has(alert, 'The configuration changed since this preview. Preview again');
    await userEvent.click(within(alert).getByRole('button', { name: 'Preview again' }));
    await waitFor(() => expect(ops('PreviewConfigImport')).toHaveLength(2));
    expect(ops('PreviewConfigImport')[1]).toEqual({ uploadKey: 'stage/config_bundle/k1' });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Apply this diff' }));
    expect(await screen.findByText('Import run run-2 ended OK: 3 applied, 0 failed')).toBeTruthy();
    expect(ops('ApplyConfigImport').map((v) => v.expectedDiffHash)).toEqual(['hash-1', 'hash-2']);
  });

  it('REQ-API-009 AC4 other apply errors and a bad bundle are shown without a retry button', async () => {
    answers.CreateBundleUpload = upload;
    answers.PreviewConfigImport = () => diff('hash-1');
    answers.ApplyConfigImport = () => ({
      applyConfigImport: {
        run: null,
        errors: [
          { field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'The bundle is too large' },
        ],
      },
    });
    renderAdmin(<BundlesScreen bundles={bundles} />);
    await userEvent.click(screen.getByRole('button', { name: 'Upload and preview' }));
    has(await screen.findByRole('alert'), 'Choose a bundle file (.zip) first');
    await uploadBundle();
    await userEvent.click(screen.getByRole('button', { name: 'Apply this diff' }));
    const alert = await screen.findByRole('alert');
    has(alert, 'The bundle is too large');
    expect(within(alert).queryByRole('button')).toBeNull();
    answers.PreviewConfigImport = () => null;
    await uploadBundle().catch(() => undefined);
    has(await screen.findByRole('alert'), /Preview failed/);
  });

  it('REQ-API-009 AC4 an empty diff says applying changes nothing', async () => {
    answers.CreateBundleUpload = upload;
    answers.PreviewConfigImport = () => ({ previewConfigImport: { diffHash: 'h0', changes: [] } });
    renderAdmin(<BundlesScreen bundles={bundles} />);
    const preview = await uploadBundle();
    has(preview, 'applying it changes nothing');
  });
});

describe('AC5 audit log', () => {
  const ACTOR = '5b1f1b1e-0000-4000-8000-0000000000a1';
  const row = (n: number) => ({
    id: `e${n}`,
    action: 'upsertPartner',
    entityType: 'partner',
    entityId: null,
    before: n === 1 ? { name: 'Old' } : null,
    after: { name: `New ${n}` },
    at: `2026-12-2${n}T10:00:00.000Z`,
    actor: { id: ACTOR, email: 'ada@acme.example', name: 'Ada Admin' },
  });

  it('REQ-WEB-005 AC5 filters go into the URL and start at the first page', async () => {
    nav.search = 'action=old&after=c9';
    renderAdmin(<AuditScreen page={{ rows: [row(1)], pageInfo: { hasNextPage: false } }} />);
    const form = screen.getByRole('form', { name: 'Audit filters' });
    expect(within(form).getByLabelText('Action') as HTMLInputElement).toHaveProperty(
      'value',
      'old',
    );
    await userEvent.clear(within(form).getByLabelText('Action'));
    await userEvent.type(within(form).getByLabelText('Entity type'), 'partner');
    await userEvent.type(within(form).getByLabelText('Actor id'), ACTOR);
    await userEvent.type(within(form).getByLabelText('From'), '2026-12-20T09:00');
    await userEvent.click(within(form).getByRole('button', { name: 'Apply filters' }));
    const url = new URL(String(nav.push.mock.calls.at(-1)?.[0]), 'http://x');
    expect(url.pathname).toBe('/t/acme/admin/audit');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      entityType: 'partner',
      actorId: ACTOR,
      from: '2026-12-20T14:00:00.000Z',
    });
    await userEvent.click(within(form).getByRole('button', { name: 'Clear filters' }));
    expect(nav.push).toHaveBeenLastCalledWith('/t/acme/admin/audit');
    await userEvent.click(screen.getByRole('button', { name: 'First page' }));
    expect(nav.push).toHaveBeenLastCalledWith('/t/acme/admin/audit?action=old');
  });

  it('REQ-WEB-005 AC5 next page keeps the filters and adds the cursor', async () => {
    nav.search = 'entityType=partner';
    renderAdmin(
      <AuditScreen page={{ rows: [row(1)], pageInfo: { hasNextPage: true, endCursor: 'c1' } }} />,
    );
    expect(screen.getByRole('button', { name: 'First page' }).hasAttribute('disabled')).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(nav.push).toHaveBeenLastCalledWith('/t/acme/admin/audit?entityType=partner&after=c1');
  });

  it('REQ-SEC-008 AC5 a row expands to its before and after diff', async () => {
    renderAdmin(
      <AuditScreen page={{ rows: [row(1), row(2)], pageInfo: { hasNextPage: false } }} />,
    );
    const table = screen.getByRole('table', { name: 'Audit events' });
    const toggles = within(table).getAllByRole('button', { name: /Show changes/ });
    expect(toggles[0]?.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggles[0] as HTMLElement);
    expect(toggles[0]?.getAttribute('aria-expanded')).toBe('true');
    const diff = screen.getByRole('region', { name: 'Before and after for upsertPartner partner' });
    has(diff, 'Removed: - "name": "Old"');
    has(diff, 'Added: + "name": "New 1"');
    await userEvent.click(toggles[0] as HTMLElement);
    expect(screen.queryByRole('region', { name: /Before and after/ })).toBeNull();
  });

  it('REQ-SEC-008 AC5 export downloads exactly the filtered events from all pages', async () => {
    nav.search = `entityType=partner&actorId=${ACTOR}&after=c-current`;
    answers.AuditEvents = ({ after }) =>
      after == null
        ? {
            auditEvents: {
              pageInfo: { hasNextPage: true, endCursor: 'p2' },
              edges: [{ node: row(1) }, { node: row(2) }],
            },
          }
        : {
            auditEvents: {
              pageInfo: { hasNextPage: false, endCursor: 'p3' },
              edges: [{ node: row(3) }],
            },
          };
    const blobs: Blob[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: (b: Blob) => {
          blobs.push(b);
          return 'blob:audit';
        },
        revokeObjectURL: () => undefined,
      }),
    );
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    renderAdmin(
      <AuditScreen page={{ rows: [row(1)], pageInfo: { hasNextPage: true, endCursor: 'x' } }} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Export JSON' }));
    expect(await screen.findByText('Exported 3 events')).toBeTruthy();
    expect(ops('AuditEvents')).toEqual([
      { filter: { entityType: 'partner', actorId: ACTOR }, first: 200, after: null },
      { filter: { entityType: 'partner', actorId: ACTOR }, first: 200, after: 'p2' },
    ]);
    expect(JSON.parse(await (blobs[0] as Blob).text())).toEqual([row(1), row(2), row(3)]);
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(blobs).toHaveLength(2));
    const csv = await (blobs[1] as Blob).text();
    expect(csv.trim().split('\r\n')).toHaveLength(4);
    expect(click).toHaveBeenCalledTimes(2);
    click.mockRestore();
  });

  it('REQ-SEC-008 AC5 a failed export says so', async () => {
    answers.AuditEvents = () => null;
    renderAdmin(<AuditScreen page={{ rows: [], pageInfo: { hasNextPage: false } }} />);
    expect(screen.getByText('No events match the filters')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(await screen.findByText(/Export failed/)).toBeTruthy();
  });
});
