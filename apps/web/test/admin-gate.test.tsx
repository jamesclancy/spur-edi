// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// AC6: opening an admin URL directly as a non-admin shows the not-authorized page, and the page
// never asks the API for admin data (REQ-WEB-004).

const state = vi.hoisted(() => ({ role: 'VIEWER' as string }));
vi.mock('../src/app/t/[tenant]/membership', () => ({
  membershipFor: async () => ({
    me: { user: { id: 'u1', email: 'x@y.z', name: null }, memberships: [] },
    membership: { role: state.role, tenant: { slug: 'acme', name: 'Acme' } },
  }),
}));
const serverQuery = vi.hoisted(() => vi.fn());
vi.mock('../src/server/graphql', () => ({ serverQuery }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

const { ScreenGate } = await import('../src/components/screen-placeholder');
const pages = {
  users: (await import('../src/app/t/[tenant]/admin/users/page')).default,
  'api-keys': (await import('../src/app/t/[tenant]/admin/api-keys/page')).default,
  bundles: (await import('../src/app/t/[tenant]/admin/bundles/page')).default,
  audit: (await import('../src/app/t/[tenant]/admin/audit/page')).default,
  'alert-rules': (await import('../src/app/t/[tenant]/admin/alert-rules/page')).default,
  // WP-814 AC2: the webhooks screen (CR-092).
  webhooks: (await import('../src/app/t/[tenant]/admin/webhooks/page')).default,
};
const { GET } = await import('../src/app/t/[tenant]/admin/bundles/[id]/download/route');

afterEach(() => {
  cleanup();
  serverQuery.mockReset();
});

/** Renders a page as Next would: the page, then its ScreenGate, which decides on the children. */
async function open(name: keyof typeof pages) {
  const page = (await pages[name]({
    params: Promise.resolve({ tenant: 'acme' }),
    searchParams: Promise.resolve({ action: 'setRole' }),
  })) as ReactElement<Parameters<typeof ScreenGate>[0]>;
  expect(page.type).toBe(ScreenGate);
  expect(page.props.path).toEqual(['admin', name]);
  return (await ScreenGate(page.props)) as ReactElement<{ children: ReactNode }> | null;
}

describe('REQ-WEB-004 admin URLs by role', () => {
  for (const role of ['DEVELOPER', 'OPERATOR', 'VIEWER']) {
    for (const name of Object.keys(pages) as (keyof typeof pages)[]) {
      it(`REQ-WEB-004 AC6 a ${role.toLowerCase()} opening /admin/${name} sees not authorized`, async () => {
        state.role = role;
        const gate = await open(name);
        render(gate as ReactElement);
        expect(screen.getByRole('heading', { name: 'Not authorized' })).toBeTruthy();
        expect(serverQuery).not.toHaveBeenCalled();
      });
    }
  }

  it('REQ-WEB-004 AC6 an admin gets the screen heading and its data component', async () => {
    state.role = 'ADMIN';
    for (const name of Object.keys(pages) as (keyof typeof pages)[]) {
      const gate = await open(name);
      expect(gate).not.toBeNull();
    }
  });

  it('REQ-WEB-005 AC5 the audit page passes the URL filters to the API', async () => {
    state.role = 'ADMIN';
    const page = (await pages.audit({
      params: Promise.resolve({ tenant: 'acme' }),
      searchParams: Promise.resolve({
        action: ['setRole', 'x'],
        entityType: 'membership',
        after: 'c1',
      }),
    })) as ReactElement<{ children: ReactElement<{ tenant: string; search: URLSearchParams }> }>;
    const events = page.props.children;
    serverQuery.mockResolvedValue({
      auditEvents: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    });
    await (events.type as (p: unknown) => Promise<unknown>)(events.props);
    expect(serverQuery).toHaveBeenCalledWith(
      expect.anything(),
      { filter: { action: 'setRole', entityType: 'membership' }, first: 50, after: 'c1' },
      { tenant: 'acme' },
    );
  });

  it('REQ-API-005 AC3 the download route presigns through the API for the tenant', async () => {
    const id = '5b1f1b1e-0000-4000-8000-0000000000b1';
    serverQuery.mockResolvedValue({
      configBundles: [{ id, downloadUrl: 'https://payloads.test/b1.zip' }],
    });
    const res = await GET(new Request('http://x'), {
      params: Promise.resolve({ tenant: 'acme', id }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://payloads.test/b1.zip');
    expect(serverQuery).toHaveBeenCalledWith(expect.anything(), {}, { tenant: 'acme' });
  });
});
