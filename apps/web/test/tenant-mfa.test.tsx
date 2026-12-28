// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLRequestError } from '../src/lib/graphql';

// WP-711 deliverable 6 (CR-041): the MFA-required page in the tenant layout and the tenant's MFA
// toggle on the users screen.

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/users',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
const state = vi.hoisted(() => ({
  mfaRequired: true as boolean | undefined,
  meRefused: null as Error | null,
}));
vi.mock('../src/app/t/[tenant]/membership', () => ({
  membershipFor: async () => {
    if (state.meRefused) throw state.meRefused;
    return {
      me: { user: { id: 'u1', email: 'ada@acme.example', name: 'Ada' }, memberships: [] },
      membership: {
        role: 'ADMIN',
        tenant: { id: 't1', slug: 'acme', name: 'Acme', mfaRequired: state.mfaRequired },
      },
    };
  },
}));
const serverQuery = vi.hoisted(() => vi.fn());
const getMe = vi.hoisted(() => vi.fn());
vi.mock('../src/server/graphql', () => ({ serverQuery, getMe }));
vi.mock('../src/components/app-shell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="shell">{children}</div>,
}));

const TenantLayout = (await import('../src/app/t/[tenant]/layout')).default;
const Home = (await import('../src/app/page')).default;
const { TenantMfaSetting } = await import('../src/components/admin/tenant-mfa-setting');
const { TenantProviders } = await import('../src/components/providers');
const ADMIN_ROLE = 'ADMIN' as const;

const MFA_ERROR = new GraphQLRequestError(
  [
    {
      message: 'This tenant requires multi-factor sign-in. Turn on MFA and sign in again.',
      extensions: { code: 'FORBIDDEN', reason: 'MFA_REQUIRED' },
    },
  ],
  403,
);

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answer: (v: Record<string, unknown>) => unknown = () => null;

beforeEach(() => {
  state.mfaRequired = true;
  state.meRefused = null;
  serverQuery.mockReset();
  getMe.mockReset();
  nav.refresh.mockReset();
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: unknown }) => {
      const body = JSON.parse(String(init.body)) as Call;
      calls.push(body);
      return new Response(JSON.stringify({ data: answer(body.variables) }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const layout = async () =>
  render(
    (await TenantLayout({
      params: Promise.resolve({ tenant: 'acme' }),
      children: <p>tenant data</p>,
    })) as ReactElement,
  );

describe('WP-711 AC7 the MFA-required page', () => {
  it('WP-711 AC7 CR-041 a session without MFA in a tenant that requires it sees the page and no tenant data', async () => {
    serverQuery.mockRejectedValue(MFA_ERROR);
    await layout();
    expect(screen.getByRole('heading', { name: 'Multi-factor sign-in required' })).toBeTruthy();
    const signOut = screen.getByRole('button', { name: 'Sign out' });
    expect(signOut.closest('form')?.getAttribute('action')).toBe('/auth/logout');
    expect(screen.queryByText('tenant data')).toBeNull();
    expect(screen.queryByTestId('shell')).toBeNull();
    // The probe is a tenant-scoped request: the API decides, the console only shows it.
    expect(serverQuery.mock.calls[0]?.[2]).toEqual({ tenant: 'acme' });
  });

  it('WP-711 AC7 a single-tenant user whose unscoped me is refused with MFA_REQUIRED sees the page, not an error', async () => {
    // The API scopes a user with one membership to it, so even `me` without a tenant header is
    // refused when that tenant requires MFA.
    state.meRefused = MFA_ERROR;
    await layout();
    expect(screen.getByRole('heading', { name: 'Multi-factor sign-in required' })).toBeTruthy();
    expect(screen.getByText('Your tenant requires multi-factor sign-in.')).toBeTruthy();
    expect(screen.queryByText('tenant data')).toBeNull();
    expect(screen.queryByTestId('shell')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Choose a tenant' })).toBeNull();
  });

  it('WP-711 AC7 the root page shows the MFA-required page when the unscoped me is refused', async () => {
    getMe.mockRejectedValue(MFA_ERROR);
    render((await Home()) as ReactElement);
    expect(screen.getByRole('heading', { name: 'Multi-factor sign-in required' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Choose a tenant' })).toBeNull();
  });

  it('WP-711 another refusal of the unscoped me is not mistaken for the MFA page', async () => {
    state.meRefused = new Error('network');
    await expect(layout()).rejects.toThrow('network');
    getMe.mockRejectedValue(new Error('network'));
    await expect(Home()).rejects.toThrow('network');
  });

  it('WP-711 AC7 a session with MFA gets the shell and the page', async () => {
    serverQuery.mockResolvedValue({ me: {} });
    await layout();
    expect(screen.getByText('tenant data')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Multi-factor sign-in required' })).toBeNull();
  });

  it('WP-711 AC5 a tenant without the setting is not probed', async () => {
    state.mfaRequired = false;
    await layout();
    expect(serverQuery).not.toHaveBeenCalled();
    expect(screen.getByText('tenant data')).toBeTruthy();
  });

  it('WP-711 any other probe failure is not mistaken for the MFA page', async () => {
    serverQuery.mockRejectedValue(new Error('network'));
    await expect(layout()).rejects.toThrow('network');
  });
});

describe('WP-711 deliverable 6 the tenant MFA toggle', () => {
  const renderSetting = (required: boolean) =>
    render(
      <TenantProviders tenant="acme" role={ADMIN_ROLE}>
        <TenantMfaSetting required={required} />
      </TenantProviders>,
    );

  it('WP-711 AC3 turning it on sends setTenantMfaRequired and refreshes on success', async () => {
    answer = () => ({
      setTenantMfaRequired: { tenant: { id: 't1', mfaRequired: true }, errors: [] },
    });
    renderSetting(false);
    const box = screen.getByRole('checkbox', { name: /Require multi-factor sign-in/ });
    expect((box as HTMLInputElement).checked).toBe(false);
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(calls.map((c) => [c.operationName, c.variables])).toEqual([
      ['SetTenantMfaRequired', { required: true }],
    ]);
    expect(screen.getByRole('status').textContent).toMatch(/now requires multi-factor sign-in/);
  });

  it('WP-711 AC3 the lock-out guard comes back as a message, and nothing is refreshed', async () => {
    answer = () => ({
      setTenantMfaRequired: {
        tenant: null,
        errors: [
          {
            field: ['required'],
            code: 'MFA_REQUIRED',
            message: 'Sign in with multi-factor authentication before requiring it for the tenant',
          },
        ],
      },
    });
    renderSetting(false);
    await userEvent.click(screen.getByRole('checkbox', { name: /Require multi-factor sign-in/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/before requiring it/);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('WP-711 the Save button is off until the setting changes', async () => {
    renderSetting(true);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
