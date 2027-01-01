// @vitest-environment happy-dom
import { type Role, RoleProvider } from '@spur/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { node } from './trace-fixture';

// WP-910 AC2, AC3, AC5 and AC6: the help link in the header of every section 14 screen, the link
// beside an error's help text, keyboard reach and focus, and the same links for every role.

const path = vi.hoisted(() => ({ current: '/t/acme' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => path.current,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('../src/components/command-palette', () => ({ CommandPalette: () => null }));
vi.mock('../src/components/tenant-switcher', () => ({ TenantSwitcher: () => null }));

const { AppShell } = await import('../src/components/app-shell');
const { TenantProviders } = await import('../src/components/providers');
const { NodeDetails } = await import('../src/components/trace/node-details');
const { HelpLink } = await import('../src/components/help-link');
const { SCREENS } = await import('../src/lib/nav');
const { SCREEN_HELP, helpHref } = await import('../src/lib/help-links');

afterEach(cleanup);

const ROLES: Role[] = ['VIEWER', 'OPERATOR', 'DEVELOPER', 'ADMIN'];

function shell(role: Role, at: string) {
  path.current = at;
  return render(
    <TenantProviders tenant="acme" role={role}>
      <AppShell tenant="acme" role={role} userName="Ada" tenants={[]}>
        <p>content</p>
      </AppShell>
    </TenantProviders>,
  );
}

const headerHelp = () =>
  within(screen.getByRole('banner')).getByRole('link', { name: /^Help: .* in the user guide$/ });

describe('WP-910 AC2 every section 14 screen links its guide page', () => {
  for (const s of SCREENS) {
    it(`WP-910 AC2 ${s.title} (/t/[tenant]/${s.path}) shows a help link to its guide page`, () => {
      shell('ADMIN', s.path ? `/t/acme/${s.path}` : '/t/acme');
      const target = SCREEN_HELP[s.path];
      expect(target).toBeDefined();
      const link = headerHelp();
      expect(link.getAttribute('href')).toBe(helpHref(target ?? { page: '', label: '' }));
      expect(link.getAttribute('href')).toMatch(/^\/docs\/[\w/-]+\.html(#[\w-]+)?$/);
      // Same tab unless the user asks otherwise.
      expect(link.getAttribute('target')).toBeNull();
    });
  }

  it('WP-910 AC2 item pages link the guide page of their screen', () => {
    shell('ADMIN', '/t/acme/config/channels/c1');
    expect(headerHelp().getAttribute('href')).toBe('/docs/channels/index.html');
  });

  it('WP-910 AC2 the Users, Sign-in and Webhooks screens link the access, sign-in and webhook guides', () => {
    const expected: Record<string, string> = {
      'admin/users': '/docs/admin/access.html',
      'admin/api-keys': '/docs/admin/access.html#api-keys',
      'admin/sign-in': '/docs/admin/sign-in.html',
      'admin/webhooks': '/docs/integrate/webhooks.html',
      'config/grammars': '/docs/grammars/index.html',
    };
    for (const [screenPath, href] of Object.entries(expected)) {
      shell('ADMIN', `/t/acme/${screenPath}`);
      expect(headerHelp().getAttribute('href'), screenPath).toBe(href);
      cleanup();
    }
  });

  it('WP-910 AC2 a path that is no screen shows no help link', () => {
    shell('ADMIN', '/t/acme/nowhere');
    expect(within(screen.getByRole('banner')).queryByRole('link', { name: /^Help:/ })).toBeNull();
  });
});

describe('WP-910 AC6 REQ-WEB-004 help links show for every role', () => {
  for (const role of ROLES) {
    it(`WP-910 AC6 a ${role.toLowerCase()} sees the help link and the same navigation as before`, () => {
      shell(role, '/t/acme/config/channels');
      expect(headerHelp().getAttribute('href')).toBe('/docs/channels/index.html');
      // No action control comes with it: the header still has only the sign-out button.
      expect(
        within(screen.getByRole('banner'))
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual(expect.arrayContaining(['Sign out']));
    });
  }
});

describe('WP-910 AC5 REQ-WEB-007 help links are keyboard reachable with visible focus', () => {
  it('WP-910 AC5 Tab reaches the header help link, which shows the focus ring', async () => {
    shell('VIEWER', '/t/acme/runs');
    const user = userEvent.setup();
    const link = headerHelp();
    for (let i = 0; i < 20 && document.activeElement !== link; i += 1) await user.tab();
    expect(document.activeElement).toBe(link);
    expect(link.className).toMatch(/focus-visible:outline/);
  });

  it('WP-910 AC5 the accessible name starts with the visible text and says where it goes', () => {
    render(<HelpLink target={{ page: 'concepts.html', anchor: 'routes', label: 'Routes' }} />);
    const link = screen.getByRole('link');
    expect(link.textContent).toBe('Help');
    expect(link.getAttribute('aria-label')).toBe('Help: Routes in the user guide');
    expect(link.getAttribute('href')).toBe('/docs/concepts.html#routes');
  });
});

describe('WP-910 AC3 REQ-ENG-007 an error shown with its help text links its code', () => {
  const withRole = (role: Role, ui: ReactNode) => (
    <QueryClientProvider client={new QueryClient()}>
      <RoleProvider value={role}>{ui}</RoleProvider>
    </QueryClientProvider>
  );
  const failed = (code: string, help: string | null) =>
    node('doc-x', {
      kind: 'DOCUMENT',
      direction: 'IN',
      stage: 'PARSED',
      status: 'ERROR',
      error: { code, message: 'Segment UNH missing', severity: 'ERROR', retryable: false, help },
    });

  for (const role of ROLES) {
    it(`WP-910 AC3 AC6 a ${role.toLowerCase()} gets the error reference link beside the help text`, () => {
      render(
        withRole(
          role,
          <NodeDetails node={failed('PARSE_SYNTAX', 'Check the sender')} currentId="x" />,
        ),
      );
      const section = screen.getByRole('region', { name: /Error/ });
      expect(within(section).getByText('Check the sender')).toBeTruthy();
      expect(
        within(section)
          .getByRole('link', { name: 'Help: PARSE_SYNTAX in the user guide' })
          .getAttribute('href'),
      ).toBe('/docs/reference/errors.html#PARSE_SYNTAX');
    });
  }

  it('WP-910 AC3 a code of the tenant’s own links the error list; no help text, no link', () => {
    render(
      withRole('ADMIN', <NodeDetails node={failed('ORDER_LATE', 'Ask the buyer')} currentId="x" />),
    );
    expect(
      screen.getByRole('link', { name: /ORDER_LATE in the user guide/ }).getAttribute('href'),
    ).toBe('/docs/reference/errors.html#error-codes');
    cleanup();
    render(withRole('ADMIN', <NodeDetails node={failed('PARSE_SYNTAX', null)} currentId="x" />));
    expect(screen.queryByRole('link', { name: /in the user guide/ })).toBeNull();
  });
});
