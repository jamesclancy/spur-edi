// @vitest-environment happy-dom

import type { Role } from '@spur/ui';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WP-712 AC7: the alert rules screen (CR-042) with mocked GraphQL.

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/alert-rules',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const { AlertRulesScreen } = await import('../src/components/admin/alert-rules-screen');
const { AlertRulesQuery } = await import('../src/lib/alert-rule-documents');
const { TenantProviders } = await import('../src/components/providers');

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, unknown> = {};
const URL_VALUE = 'https://hooks.example.com/services/T0/B0/write-only-712';

const RULES = [
  {
    name: 'Mail',
    errorCodes: ['CHANNEL_AUTH'],
    partnerIds: null,
    ackOverdue: false,
    notifyKind: 'EMAIL' as const,
    emailTo: ['ops@example.com'],
    webhookSet: false,
  },
  {
    name: 'Slack',
    errorCodes: null,
    partnerIds: null,
    ackOverdue: true,
    notifyKind: 'WEBHOOK' as const,
    emailTo: [],
    webhookSet: true,
  },
  {
    name: 'Teams',
    errorCodes: null,
    partnerIds: null,
    ackOverdue: true,
    notifyKind: 'WEBHOOK' as const,
    emailTo: [],
    webhookSet: false,
  },
];

beforeEach(() => {
  calls = [];
  answers = {};
  nav.refresh.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: unknown }) => {
      const body = JSON.parse(String(init.body)) as Call;
      calls.push(body);
      return new Response(JSON.stringify({ data: answers[body.operationName] ?? null }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ADMIN_ROLE: Role = 'ADMIN';
const renderScreen = () =>
  render(
    <TenantProviders tenant="acme" role={ADMIN_ROLE}>
      <AlertRulesScreen rules={RULES} />
    </TenantProviders>,
  );

describe('WP-712 AC7 alert rules screen', () => {
  it('REQ-CH-004 WP-712 AC7 the screen shows webhookSet for each webhook rule', () => {
    renderScreen();
    const table = screen.getByRole('table', { name: 'Alert rules' });
    expect(within(table).getByRole('row', { name: /Slack/ }).textContent).toContain('URL set');
    expect(within(table).getByRole('row', { name: /Teams/ }).textContent).toContain('no URL set');
    expect(screen.getByRole('button', { name: 'Replace webhook URL of Slack' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Set webhook URL of Teams' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /webhook URL of Mail/ })).toBeNull();
  });

  it('REQ-CH-004 REQ-SEC-003 WP-712 AC7 the webhook field is write-only', async () => {
    answers.SetAlertRuleWebhook = {
      setAlertRuleWebhook: { rules: [{ name: 'Slack', webhookSet: true }], errors: [] },
    };
    // No document can read a URL back.
    expect(String(AlertRulesQuery)).not.toMatch(/\burl\b/);
    renderScreen();
    await userEvent.click(screen.getByRole('button', { name: 'Replace webhook URL of Slack' }));
    const field = screen.getByLabelText('New webhook URL') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.value).toBe('');
    await userEvent.type(field, URL_VALUE);
    await userEvent.click(screen.getByRole('button', { name: 'Replace URL' }));
    expect(calls.map((c) => [c.operationName, c.variables])).toEqual([
      ['SetAlertRuleWebhook', { name: 'Slack', url: URL_VALUE }],
    ]);
    expect(field.value).toBe('');
    expect(document.body.innerHTML).not.toContain('write-only-712');
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-CON-003 WP-712 AC7 schema messages show before anything is sent', async () => {
    renderScreen();
    await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    const form = screen.getByRole('form', { name: 'Alert rule' });
    await userEvent.type(within(form).getByLabelText('Name'), 'Mail');
    await userEvent.type(within(form).getByLabelText('Email recipients'), 'ops@example.com');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(form.textContent).toContain('An alert rule needs at least one condition');
    expect(form.textContent).toContain('Another rule has this name');
    expect(calls).toEqual([]);
  });

  it('REQ-ARC-006 WP-712 AC7 an edit sends the whole list with the rule changed', async () => {
    answers.SetAlertRules = { setAlertRules: { rules: [], errors: [] } };
    renderScreen();
    await userEvent.click(screen.getByRole('button', { name: 'Edit Mail' }));
    const form = screen.getByRole('form', { name: 'Alert rule' });
    const codes = within(form).getByLabelText('Error codes');
    await userEvent.clear(codes);
    await userEvent.type(codes, 'CHANNEL_AUTH, CHANNEL_UNREACHABLE');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    const sent = calls[0]?.variables.rules as { name: string; errorCodes: string[] | null }[];
    expect(sent.map((r) => r.name)).toEqual(['Mail', 'Slack', 'Teams']);
    expect(sent[0]?.errorCodes).toEqual(['CHANNEL_AUTH', 'CHANNEL_UNREACHABLE']);
  });
});
