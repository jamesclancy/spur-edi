// @vitest-environment happy-dom

import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WP-814: the webhooks screen (CR-092, REQ-API-016) with mocked GraphQL.

const nav = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
  usePathname: () => '/t/acme/admin/webhooks',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const { WebhooksScreen } = await import('../src/components/admin/webhooks-screen');
const { WebhooksPageQuery, WebhookDeliveriesQuery } = await import('../src/lib/webhook-documents');
const { TenantProviders } = await import('../src/components/providers');
type WebhookRow = import('../src/lib/webhooks').WebhookRow;

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
let answers: Record<string, (v: Record<string, unknown>) => unknown> = {};
const URL_VALUE = 'https://erp.example.com/hooks/write-only-814';
const SECRET = 'whsec-shown-once-814-AbCdEfGhIjKlMnOpQrStUvWxYz0';

const ERP: WebhookRow = {
  id: '0b6f8d2c-0000-4000-8000-000000000001',
  name: 'ERP',
  events: ['SENT', 'ACKNOWLEDGED'],
  partnerIds: ['p1'],
  messageTypes: null,
  includeTest: false,
  active: true,
  urlSet: true,
  rotationEndsAt: null,
};
const AUDIT: WebhookRow = {
  ...ERP,
  id: '0b6f8d2c-0000-4000-8000-000000000002',
  name: 'Audit',
  events: ['FAILED'],
  partnerIds: null,
  urlSet: false,
};
const PARTNERS = [
  { id: 'p1', code: 'ACME', name: 'Acme Corp' },
  { id: 'p2', code: 'GLOBEX', name: 'Globex' },
];
const delivery = (n: number, outcome: string) => ({
  id: `d${n}`,
  at: '2026-12-30T09:00:00.000Z',
  attempt: 1,
  events: 1,
  status: outcome === 'delivered' ? 200 : null,
  outcome,
  error: outcome === 'delivered' ? null : 'CHANNEL_UNREACHABLE',
});
const page = (nodes: ReturnType<typeof delivery>[], hasNextPage = false) => ({
  webhookDeliveries: {
    pageInfo: { hasNextPage, endCursor: hasNextPage ? 'c2' : null },
    edges: nodes.map((node) => ({ node })),
  },
});

beforeEach(() => {
  calls = [];
  answers = { WebhookDeliveries: () => page([]) };
  nav.refresh.mockReset();
  nav.push.mockReset();
  nav.search = '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: unknown }) => {
      const body = JSON.parse(String(init.body)) as Call;
      calls.push(body);
      const answer = answers[body.operationName];
      return new Response(JSON.stringify({ data: answer ? answer(body.variables) : null }), {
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

const ADMIN_ROLE: Role = 'ADMIN';
const ui = (subscriptions = [ERP, AUDIT]) => (
  <TenantProviders tenant="acme" role={ADMIN_ROLE}>
    <WebhooksScreen
      subscriptions={subscriptions}
      partners={PARTNERS}
      messageTypes={['850', 'ORDERS']}
    />
  </TenantProviders>
);
const mutations = () => calls.filter((c) => c.operationName !== 'WebhookDeliveries');

describe('WP-814 webhooks screen', () => {
  it('REQ-API-016 WP-814 AC1 the list shows events, partners by code and whether a URL is set', () => {
    render(ui());
    const table = screen.getByRole('table', { name: 'Webhook subscriptions' });
    const erp = within(table).getByRole('row', { name: /ERP/ });
    expect(erp.textContent).toContain('Sent, Acknowledged');
    expect(erp.textContent).toContain('ACME');
    expect(erp.textContent).toContain('URL set');
    const audit = within(table).getByRole('row', { name: /Audit/ });
    expect(audit.textContent).toContain('Any partner');
    expect(audit.textContent).toContain('No URL set');
  });

  it('REQ-API-016 WP-814 AC1 an admin creates a subscription with partner and message type pickers', async () => {
    answers.UpsertWebhookSubscription = () => ({
      upsertWebhookSubscription: { subscription: { id: 'new' }, errors: [] },
    });
    render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Add subscription' }));
    const form = screen.getByRole('form', { name: 'Webhook subscription' });
    await userEvent.type(within(form).getByLabelText('Name'), 'Billing');
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Sent' }));
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Failed' }));
    await userEvent.click(within(form).getByRole('checkbox', { name: 'GLOBEX (Globex)' }));
    await userEvent.click(within(form).getByRole('checkbox', { name: 'ORDERS' }));
    await userEvent.type(within(form).getByLabelText('Other message types'), 'INVOIC');
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(mutations().map((c) => [c.operationName, c.variables])).toEqual([
      [
        'UpsertWebhookSubscription',
        {
          input: {
            id: null,
            name: 'Billing',
            events: ['SENT', 'FAILED'],
            partnerIds: ['p2'],
            messageTypes: ['ORDERS', 'INVOIC'],
            includeTest: false,
            active: true,
          },
        },
      ],
    ]);
    expect(nav.refresh).toHaveBeenCalled();
    expect(screen.queryByRole('form', { name: 'Webhook subscription' })).toBeNull();
  });

  it('REQ-CON-003 WP-814 AC1 missing name and events show before anything is sent', async () => {
    render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Add subscription' }));
    const form = screen.getByRole('form', { name: 'Webhook subscription' });
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(form.textContent).toContain('Enter a name');
    expect(form.textContent).toContain('Choose at least one event');
    expect(mutations()).toEqual([]);
  });

  it('REQ-API-004 WP-814 AC1 API errors show on the form and keep it open', async () => {
    answers.UpsertWebhookSubscription = () => ({
      upsertWebhookSubscription: {
        subscription: null,
        errors: [{ field: null, code: 'CONFIG_INVALID', message: 'At most 20 subscriptions' }],
      },
    });
    render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Edit ERP' }));
    const form = screen.getByRole('form', { name: 'Webhook subscription' });
    expect((within(form).getByLabelText('Name') as HTMLInputElement).value).toBe('ERP');
    expect(
      (within(form).getByRole('checkbox', { name: 'ACME (Acme Corp)' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    await userEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText('At most 20 subscriptions')).toBeTruthy();
    expect(calls.find((c) => c.operationName === 'UpsertWebhookSubscription')?.variables).toEqual({
      input: {
        id: ERP.id,
        name: 'ERP',
        events: ['SENT', 'ACKNOWLEDGED'],
        partnerIds: ['p1'],
        messageTypes: null,
        includeTest: false,
        active: true,
      },
    });
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('REQ-API-016 WP-814 AC1 deactivate sends the same settings with active false', async () => {
    answers.UpsertWebhookSubscription = () => ({
      upsertWebhookSubscription: { subscription: { id: ERP.id }, errors: [] },
    });
    render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Deactivate ERP' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    const sent = calls.find((c) => c.operationName === 'UpsertWebhookSubscription');
    expect(sent?.variables.input).toMatchObject({ id: ERP.id, name: 'ERP', active: false });
  });

  it('REQ-API-016 WP-814 AC1 delete asks first, then deletes', async () => {
    answers.DeleteWebhookSubscription = () => ({
      deleteWebhookSubscription: { deletedId: AUDIT.id, errors: [] },
    });
    render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Delete Audit' }));
    expect(mutations()).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Delete subscription' }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(mutations().map((c) => [c.operationName, c.variables])).toEqual([
      ['DeleteWebhookSubscription', { id: AUDIT.id }],
    ]);
  });

  it('REQ-SEC-003 WP-814 AC1 the URL field is write-only and never shown again', async () => {
    answers.SetWebhookUrl = () => ({
      setWebhookUrl: { subscription: { id: AUDIT.id, urlSet: true }, errors: [] },
    });
    expect(String(WebhooksPageQuery)).not.toMatch(/\burl\b/);
    render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Set URL of Audit' }));
    const field = screen.getByLabelText('New webhook URL') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.value).toBe('');
    await userEvent.type(field, URL_VALUE);
    await userEvent.click(screen.getByRole('button', { name: 'Set URL' }));
    expect(mutations().map((c) => [c.operationName, c.variables])).toEqual([
      ['SetWebhookUrl', { id: AUDIT.id, url: URL_VALUE }],
    ]);
    expect(field.value).toBe('');
    expect(document.body.innerHTML).not.toContain('write-only-814');
    expect(nav.refresh).toHaveBeenCalled();
  });

  it('REQ-SEC-005 REQ-SEC-017 WP-814 AC1 a rotated secret shows once with a copy button and is gone after close', async () => {
    answers.RotateWebhookSecret = () => ({
      rotateWebhookSecret: {
        subscription: { id: ERP.id, rotationEndsAt: '2026-12-31T09:00:00.000Z' },
        secret: SECRET,
        errors: [],
      },
    });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    expect(String(WebhooksPageQuery)).not.toMatch(/\bsecret\b/);
    expect(String(WebhookDeliveriesQuery)).not.toMatch(/\bsecret\b/);
    const view = render(ui());
    await userEvent.click(screen.getByRole('button', { name: 'Rotate secret of ERP' }));
    const dialog = await screen.findByRole('dialog', { name: 'Signing secret of ERP' });
    expect((within(dialog).getByLabelText('Secret') as HTMLInputElement).value).toBe(SECRET);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy secret' }));
    expect(writeText).toHaveBeenCalledWith(SECRET);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(SECRET);
    // Reopening the screen (a fresh render from the API's list) never shows it.
    view.unmount();
    render(ui([{ ...ERP, rotationEndsAt: '2026-12-31T09:00:00.000Z' }, AUDIT]));
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(screen.getByRole('row', { name: /ERP/ }).textContent).toContain(
      'Old secret signs until',
    );
  });

  it('REQ-API-016 WP-814 AC3 send test event adds a delivery log row after the next poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let rows: ReturnType<typeof delivery>[] = [];
    answers.WebhookDeliveries = () => page(rows);
    answers.SendTestWebhook = () => {
      rows = [delivery(1, 'delivered')];
      return { sendTestWebhook: { subscription: { id: ERP.id }, errors: [] } };
    };
    render(ui());
    const log = await screen.findByRole('table', { name: 'Deliveries of ERP' });
    await waitFor(() =>
      expect(calls.some((c) => c.operationName === 'WebhookDeliveries')).toBe(true),
    );
    expect(within(log).queryByText('delivered')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send test event to ERP' }));
    expect(await screen.findByText(/Test event queued for ERP/)).toBeTruthy();
    expect(within(log).queryByText('delivered')).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await within(log).findByText('delivered')).toBeTruthy();
    expect(within(log).getByText('200')).toBeTruthy();
  });

  it('REQ-API-002 WP-814 the delivery log pages by cursor and filters by outcome', async () => {
    nav.search = `log.sub=${AUDIT.id}&log.after=c1&log.outcome=failed`;
    answers.WebhookDeliveries = () =>
      page([delivery(1, 'delivered'), delivery(2, 'failed'), delivery(3, 'failed')], true);
    render(ui());
    const log = await screen.findByRole('table', { name: 'Deliveries of Audit' });
    expect(await within(log).findAllByText('failed')).toHaveLength(2);
    expect(within(log).queryByText('delivered')).toBeNull();
    expect(within(log).getAllByText('CHANNEL_UNREACHABLE')).toHaveLength(2);
    expect(calls.find((c) => c.operationName === 'WebhookDeliveries')?.variables).toEqual({
      subscriptionId: AUDIT.id,
      first: 50,
      after: 'c1',
    });
    const pages = screen.getByRole('navigation', { name: 'Deliveries of Audit pages' });
    await userEvent.click(within(pages).getByRole('button', { name: 'Next page' }));
    expect(nav.push).toHaveBeenCalledWith(
      `/t/acme/admin/webhooks?log.sub=${AUDIT.id}&log.after=c2&log.outcome=failed`,
    );
    nav.push.mockReset();
    await userEvent.selectOptions(screen.getByLabelText('Subscription'), ERP.id);
    expect(nav.push).toHaveBeenCalledWith(`/t/acme/admin/webhooks?log.sub=${ERP.id}`);
  });

  it('REQ-SEC-017 WP-814 the help panel explains how to verify a signature', () => {
    render(ui());
    const help = screen.getByRole('region', { name: 'Verify a signature' });
    for (const text of [
      'Spur-Webhook-Id',
      'Spur-Webhook-Timestamp',
      'Spur-Webhook-Signature',
      '5 minutes',
      '24 hours',
      'createHmac',
    ]) {
      expect(help.textContent).toContain(text);
    }
  });

  it('REQ-API-016 WP-814 with no subscriptions the screen offers to add one and shows no log', () => {
    render(ui([]));
    expect(screen.getByRole('button', { name: 'Add subscription' })).toBeTruthy();
    expect(screen.queryByRole('table', { name: /Deliveries of/ })).toBeNull();
    expect(calls).toEqual([]);
  });
});
