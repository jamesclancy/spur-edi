// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WP-839 deliverable 5 (CR-094, REQ-WEB-016): the Admin-only MCP payload access toggle in the
// tenant security settings, with a confirmation that names the model-provider risk.

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/users',
  useSearchParams: () => new URLSearchParams(),
}));

const serverQuery = vi.hoisted(() => vi.fn());
vi.mock('../src/server/graphql', () => ({ serverQuery, getMe: vi.fn() }));
vi.mock('../src/app/t/[tenant]/membership', () => ({
  membershipFor: async () => ({
    me: { memberships: [] },
    membership: {
      role: 'ADMIN',
      tenant: { id: 't1', slug: 'acme', name: 'Acme', mfaRequired: false },
    },
  }),
}));

const { TenantMcpPayloadSetting } = await import(
  '../src/components/admin/tenant-mcp-payload-setting'
);
const UsersPage = (await import('../src/app/t/[tenant]/admin/users/page')).default;
const { TenantMcpPayloadAccessQuery } = await import('../src/lib/admin-documents');
const { TenantProviders } = await import('../src/components/providers');

type Role = 'ADMIN' | 'DEVELOPER' | 'OPERATOR' | 'VIEWER';
type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answer: (v: Record<string, unknown>) => unknown = () => null;

beforeEach(() => {
  nav.refresh.mockReset();
  serverQuery.mockReset();
  calls = [];
  answer = (v) => ({
    setTenantMcpPayloadAccess: {
      tenant: { id: 't1', mcpPayloadAccess: v.enabled === true },
      errors: [],
    },
  });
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

const view = (enabled: boolean, role: Role = 'ADMIN') =>
  render(
    <TenantProviders tenant="acme" role={role}>
      <TenantMcpPayloadSetting enabled={enabled} />
    </TenantProviders>,
  );
// The open modal hides the page from assistive technology, so look past it there.
const toggle = (hidden = false) =>
  screen.getByRole('checkbox', { name: /MCP payload access/i, hidden });
const sent = () => calls.map((c) => [c.operationName, c.variables]);

describe('WP-839 AC6 REQ-WEB-016 the MCP payload access toggle', () => {
  it('WP-839 AC6 REQ-WEB-004 non-admins do not see the toggle', () => {
    for (const role of ['DEVELOPER', 'OPERATOR', 'VIEWER'] as const) {
      view(false, role);
      expect(screen.queryByRole('checkbox', { name: /MCP payload access/i })).toBeNull();
      expect(screen.queryByRole('heading', { name: /assistant/i })).toBeNull();
      cleanup();
    }
  });

  it('WP-839 AC6 the toggle shows the current value, off by default', () => {
    view(false);
    expect((toggle() as HTMLInputElement).checked).toBe(false);
    cleanup();
    view(true);
    expect((toggle() as HTMLInputElement).checked).toBe(true);
  });

  it('WP-839 AC6 REQ-WEB-016 turning it on asks for confirmation naming the model-provider risk; nothing is sent before', async () => {
    view(false);
    await userEvent.click(toggle());
    const dialog = await screen.findByRole('dialog');
    const text = dialog.textContent ?? '';
    expect(text).toMatch(/model provider/);
    expect(text).toMatch(/personal and commercial data/);
    expect(text).toMatch(/outside (this|the) tenant's control/);
    expect(calls).toEqual([]);
    expect((toggle(true) as HTMLInputElement).checked).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(sent()).toEqual([['SetTenantMcpPayloadAccess', { enabled: true }]]);
    expect(screen.getByRole('status').textContent).toMatch(/is now on/);
  });

  it('WP-839 AC6 cancelling the confirmation sends nothing and leaves it off', async () => {
    view(false);
    await userEvent.click(toggle());
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toEqual([]);
    expect((toggle() as HTMLInputElement).checked).toBe(false);
  });

  it('WP-839 AC6 turning it off needs no confirmation and takes effect at once', async () => {
    view(true);
    await userEvent.click(toggle());
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(sent()).toEqual([['SetTenantMcpPayloadAccess', { enabled: false }]]);
    expect(screen.getByRole('status').textContent).toMatch(/is now off/);
  });

  it('WP-839 AC6 a refusal comes back as a message and nothing is refreshed', async () => {
    answer = () => {
      throw new Error('unreachable');
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }],
            }),
            { headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    view(true);
    await userEvent.click(toggle());
    expect((await screen.findByRole('alert')).textContent).toMatch(/Forbidden|failed/);
    expect(nav.refresh).not.toHaveBeenCalled();
    expect((toggle() as HTMLInputElement).checked).toBe(true);
  });

  it('WP-839 AC6 REQ-WEB-007 axe finds no violation in the setting or the open confirmation', async () => {
    const { container } = view(false);
    const options = {
      runOnly: {
        type: 'tag' as const,
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      },
      // happy-dom has no layout, so contrast is checked by the Playwright axe run.
      rules: { 'color-contrast': { enabled: false } },
    };
    const closed = await axe.run(container, options);
    expect(closed.violations.map((v) => v.id)).toEqual([]);
    await userEvent.click(toggle());
    const open = await axe.run(await screen.findByRole('dialog'), options);
    expect(
      open.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`),
    ).toEqual([]);
  });

  it("WP-839 AC6 the users screen asks the API for the tenant's value, scoped to the tenant", async () => {
    serverQuery.mockResolvedValue({
      me: {
        memberships: [
          { tenant: { id: 't2', slug: 'other', mcpPayloadAccess: false } },
          { tenant: { id: 't1', slug: 'acme', mcpPayloadAccess: true } },
        ],
      },
    });
    const page = (await UsersPage({
      params: Promise.resolve({ tenant: 'acme' }),
      searchParams: Promise.resolve({}),
    })) as ReactElement<{ children: ReactElement<{ tenant: string }>[] }>;
    const part = page.props.children.find(
      (c) => (c.type as { name?: string }).name === 'McpPayload',
    );
    if (part === undefined) throw new Error('the users page has no MCP payload part');
    expect(part.props).toEqual({ tenant: 'acme' });
    const render = part.type as (p: unknown) => Promise<ReactElement<{ enabled: boolean }>>;
    const rendered = await render(part.props);
    expect(serverQuery).toHaveBeenCalledWith(TenantMcpPayloadAccessQuery, {}, { tenant: 'acme' });
    expect(rendered.type).toBe(TenantMcpPayloadSetting);
    expect(rendered.props).toEqual({ enabled: true });
  });
});

describe('WP-910 AC2 the MCP payload toggle links the MCP guide', () => {
  it('WP-910 AC2 the toggle links the payload access section of the MCP guide', () => {
    view(false);
    expect(screen.getByRole('link', { name: /MCP payload access/i }).getAttribute('href')).toBe(
      '/docs/integrate/mcp.html#payload-access',
    );
  });
});
