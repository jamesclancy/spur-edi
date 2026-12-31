// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WP-810 deliverable 5 (section 14 Sign-in, REQ-SEC-016, Q-967): the tenant's provider form with a
// write-only client secret, the domain list with its TXT records, verify and turn on.

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/sign-in',
  useSearchParams: () => new URLSearchParams(),
}));

const { SignInScreen } = await import('../src/components/admin/sign-in-screen');
const { TenantProviders } = await import('../src/components/providers');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answer: (call: Call) => unknown = () => null;

const ADMIN_ROLE = 'ADMIN' as const;
const DOMAIN = {
  domain: 'acme.example',
  verified: false,
  txtRecordName: '_spur-verify.acme.example',
  txtRecordValue: 'spur-verify=abc',
};
const PROVIDER = { type: 'OIDC' as const, enabled: false, domains: [DOMAIN] };
const payload = (provider: unknown, errors: unknown[] = []) => ({ provider, errors });

beforeEach(() => {
  calls = [];
  nav.refresh.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: unknown }) => {
      const call = JSON.parse(String(init.body)) as Call;
      calls.push(call);
      return Response.json({ data: answer(call) });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderScreen = (provider: typeof PROVIDER | null, mfaRequired = false) =>
  render(
    <TenantProviders tenant="acme" role={ADMIN_ROLE}>
      <SignInScreen provider={provider} mfaRequired={mfaRequired} />
    </TenantProviders>,
  );

describe('WP-810 deliverable 5 the /admin/sign-in screen', () => {
  it('WP-810 AC6 REQ-SEC-003 the OIDC form sends the secret once and never shows it', async () => {
    answer = () => ({ setTenantIdentityProvider: payload(PROVIDER) });
    renderScreen(null);
    const form = screen.getByRole('form', { name: 'Identity provider' });
    await userEvent.selectOptions(within(form).getByLabelText('Type'), 'OIDC');
    await userEvent.type(within(form).getByLabelText('Issuer URL'), 'https://login.acme.example');
    await userEvent.type(within(form).getByLabelText('Client ID'), 'spur');
    const secret = within(form).getByLabelText('Client secret') as HTMLInputElement;
    expect(secret.type).toBe('password');
    expect(secret.autocomplete).toBe('new-password');
    await userEvent.type(secret, 's3cret');
    await userEvent.click(within(form).getByRole('button', { name: 'Save provider' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(calls.map((c) => [c.operationName, c.variables])).toEqual([
      [
        'SetTenantIdentityProvider',
        {
          input: {
            type: 'OIDC',
            url: 'https://login.acme.example',
            clientId: 'spur',
            clientSecret: 's3cret',
          },
        },
      ],
    ]);
    expect(secret.value).toBe('');
    expect(document.body.textContent).not.toContain('s3cret');
  });

  it('WP-810 AC6 a SAML provider takes a metadata URL only; refusals are shown', async () => {
    answer = () => ({
      setTenantIdentityProvider: payload(null, [
        { field: ['input', 'url'], code: 'VALIDATION', message: 'Must be an https URL' },
      ]),
    });
    renderScreen(null);
    const form = screen.getByRole('form', { name: 'Identity provider' });
    expect(within(form).queryByLabelText('Client secret')).toBeNull();
    await userEvent.type(within(form).getByLabelText('Metadata URL'), 'http://idp.example/m');
    await userEvent.click(within(form).getByRole('button', { name: 'Save provider' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Must be an https URL');
    expect(calls[0]?.variables).toEqual({ input: { type: 'SAML', url: 'http://idp.example/m' } });
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('WP-810 AC6 the domain list shows the TXT record; claim, verify and turn on', async () => {
    answer = (call) => ({
      [call.operationName === 'ClaimEmailDomain'
        ? 'claimEmailDomain'
        : call.operationName === 'VerifyEmailDomain'
          ? 'verifyEmailDomain'
          : 'setTenantIdentityProviderEnabled']: payload(PROVIDER),
    });
    renderScreen(PROVIDER);
    const table = screen.getByRole('table', { name: 'Email domains' });
    const row = within(table).getByRole('row', { name: /acme\.example/ });
    expect(row.textContent).toContain('_spur-verify.acme.example');
    expect(row.textContent).toContain('spur-verify=abc');
    expect(row.textContent).toContain('Not verified');
    await userEvent.click(within(row).getByRole('button', { name: 'Verify acme.example' }));
    const claim = screen.getByRole('form', { name: 'Add a domain' });
    await userEvent.type(within(claim).getByLabelText('Domain'), 'corp.acme.example');
    await userEvent.click(within(claim).getByRole('button', { name: 'Add domain' }));
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.map((c) => [c.operationName, c.variables])).toEqual([
      ['VerifyEmailDomain', { domain: 'acme.example' }],
      ['ClaimEmailDomain', { domain: 'corp.acme.example' }],
      ['SetTenantIdentityProviderEnabled', { enabled: true }],
    ]);
  });

  it('WP-810 Q-967 tenants that require MFA are told federated sign-ins do not satisfy it yet', () => {
    renderScreen(PROVIDER, true);
    expect(screen.getByRole('note').textContent).toMatch(/do not count as multi-factor/);
    cleanup();
    renderScreen(PROVIDER, false);
    expect(screen.queryByRole('note')).toBeNull();
  });
});
