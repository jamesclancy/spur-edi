// @vitest-environment happy-dom
// WP-856: find a partner's documents by code or name. The list screens' partner picker (AC1, AC2,
// AC4, AC5) and the partner item page's links to the partner's documents and files (AC3, AC4).
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: vi.fn() }),
  usePathname: () => '/t/acme/documents',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { DocumentsScreen } = await import('../src/components/documents-screen');
const { InboundScreen } = await import('../src/components/inbound-screen');
const { OutboundScreen } = await import('../src/components/outbound-screen');
const { ErrorsScreen } = await import('../src/components/errors-screen');
const { PartnerItem } = await import('../src/components/config/partners-screen');
const { TenantProviders } = await import('../src/components/providers');
const { resolvePartner } = await import('../src/components/partner-picker');
const { buildFormSchemas } = await import('../src/lib/form-schemas');

const PASTED = '0b3f6c1e-4d2a-4f59-9a71-2c8e5d9b7a10';
const PARTNERS = [
  { id: 'p1', code: 'GLOBEX', name: 'Globex Buyer' },
  { id: 'p2', code: 'GLOBAL', name: 'Global Foods' },
  { id: 'p3', code: 'INITECH', name: 'Initech' },
];

type Call = { operationName: string; variables: Record<string, unknown> };
let calls: Call[] = [];
const answers: Record<string, (v: Record<string, unknown>) => unknown> = {
  ArtifactList: () => ({
    artifacts: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
  }),
  OutboundChannels: () => ({ channels: [] }),
  PartnerPickerSearch: ({ search }) => ({
    partners: {
      edges: PARTNERS.filter((p) =>
        [p.code, p.name].some((v) => v.toLowerCase().includes(String(search).toLowerCase())),
      ).map((node) => ({ node })),
    },
  }),
  PartnerPickerPartner: ({ id }) => ({ partner: PARTNERS.find((p) => p.id === id) ?? null }),
};

beforeEach(() => {
  nav.search = 'from=2026-12-21T00:00:00Z&to=2026-12-21T23:59:59Z';
  nav.push.mockReset();
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Call;
      calls.push(body);
      const answer = answers[body.operationName];
      return new Response(JSON.stringify({ data: answer?.(body.variables) ?? null }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.classList.remove('dark');
});

function renderAs(role: Role, ui: ReactNode, scoped = false) {
  return render(
    <TenantProviders tenant="acme" role={role} scoped={scoped}>
      <main>{ui}</main>
    </TenantProviders>,
  );
}

const last = (op: string) => calls.findLast((c) => c.operationName === op)?.variables;
const pushed = () => new URL(String(nav.push.mock.lastCall?.[0]), 'http://x').searchParams;
const picker = () => screen.getAllByRole('combobox', { name: 'Partner' })[0] as HTMLInputElement;
const apply = () => screen.getAllByRole('button', { name: 'Apply filters' })[0] as HTMLElement;

describe('WP-856 partner picker on the list screens (AC1)', () => {
  it('WP-856 AC1 REQ-WEB-005 Documents: typing a code and picking a match puts its id in the URL', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'globex');
    await user.click(await screen.findByRole('option', { name: 'GLOBEX · Globex Buyer' }));
    expect(picker().value).toBe('GLOBEX · Globex Buyer');
    expect(last('PartnerPickerSearch')).toMatchObject({ search: 'globex' });
    await user.click(apply());
    expect(pushed().get('partnerId')).toBe('p1');
  });

  it('WP-856 AC1 REQ-WEB-005 Documents: typing a name lists partners matched by name', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'glob');
    const list = await screen.findByRole('listbox');
    await waitFor(() =>
      expect(
        within(list)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['GLOBEX · Globex Buyer', 'GLOBAL · Global Foods']),
    );
    await user.click(within(list).getByRole('option', { name: 'GLOBAL · Global Foods' }));
    await user.click(apply());
    expect(pushed().get('partnerId')).toBe('p2');
  });

  it('WP-856 AC1 a typed name equal to a partner name resolves to its id without picking', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'Global Foods');
    await screen.findByRole('option', { name: 'GLOBAL · Global Foods' });
    await user.click(apply());
    expect(pushed().get('partnerId')).toBe('p2');
  });

  it('WP-856 AC1 Apply straight after typing an exact name waits for the search and uses its id', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'Initech');
    await user.click(apply());
    await waitFor(() => expect(pushed().get('partnerId')).toBe('p3'));
    expect(nav.push).toHaveBeenCalledTimes(1);
  });

  it('WP-856 AC1 text matching several partners is never applied as an id: Apply asks for a pick', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'glob');
    await user.click(apply());
    expect(await screen.findByText(/Pick a partner from the list/)).toBeTruthy();
    expect(picker().getAttribute('aria-invalid')).toBe('true');
    expect(nav.push).not.toHaveBeenCalled();
    await user.click(picker());
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(picker().value).toBe('GLOBAL · Global Foods');
    expect(screen.queryByText(/Pick a partner from the list/)).toBeNull();
    await user.click(apply());
    expect(pushed().get('partnerId')).toBe('p2');
  });

  it.each([
    ['Inbound', () => <InboundScreen />, 'VIEWER'],
    ['Outbound', () => <OutboundScreen />, 'VIEWER'],
    ['Errors', () => <ErrorsScreen />, 'OPERATOR'],
  ] as const)(
    'WP-856 AC1 REQ-WEB-005 %s has the partner picker in place of the id box',
    async (_name, ui, role) => {
      const user = userEvent.setup();
      renderAs(role, ui());
      expect(screen.queryByLabelText('Partner id')).toBeNull();
      await user.type(picker(), 'init');
      await user.click(await screen.findByRole('option', { name: 'INITECH · Initech' }));
      await user.click(apply());
      expect(pushed().get('partnerId')).toBe('p3');
    },
  );
});

describe('WP-856 resolvePartner (AC1, AC2)', () => {
  const [globex, global] = PARTNERS as [(typeof PARTNERS)[0], (typeof PARTNERS)[0]];
  it('WP-856 AC1 AC2 names a value only when the text is settled and unambiguous', () => {
    expect(resolvePartner('  ', null, undefined)).toEqual({ kind: 'value', value: '' });
    expect(resolvePartner('GLOBEX · Globex Buyer', globex, undefined)).toEqual({
      kind: 'value',
      value: 'p1',
    });
    expect(resolvePartner('Globex', null, undefined)).toEqual({ kind: 'pending' });
    expect(resolvePartner('glob', null, [globex, global])).toEqual({ kind: 'ambiguous' });
    expect(resolvePartner('global', null, [globex, global])).toEqual({
      kind: 'value',
      value: 'p2',
    });
    expect(resolvePartner('globe', null, [globex])).toEqual({ kind: 'value', value: 'p1' });
    expect(resolvePartner(PASTED, null, [])).toEqual({ kind: 'value', value: PASTED });
    expect(resolvePartner('Initech', null, 'failed')).toEqual({ kind: 'failed' });
    expect(resolvePartner(PASTED.toUpperCase(), null, 'failed')).toEqual({
      kind: 'value',
      value: PASTED.toUpperCase(),
    });
    expect(resolvePartner('GLOBEX · Globex Buyer', globex, 'failed')).toEqual({
      kind: 'value',
      value: 'p1',
    });
  });
});

describe('WP-856 a failed partner search (AC1, AC2)', () => {
  const working = answers.PartnerPickerSearch as (typeof answers)[string];
  const failing = () => {
    throw new Error('down');
  };
  beforeEach(() => {
    answers.PartnerPickerSearch = failing;
  });
  afterEach(() => {
    answers.PartnerPickerSearch = working;
  });
  const ERROR = /Couldn't search partners/;

  it('WP-856 AC1 AC2 a failed search says so, never "no match", and offers a retry', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'Initech');
    expect(await screen.findByText(ERROR)).toBeTruthy();
    expect(screen.queryByText(/No partner matches/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry partner search' })).toBeTruthy();
  });

  it.each(['Initech', 'glob'])(
    'WP-856 AC1 a name (%s) typed while the search fails is not applied: Apply shows the error',
    async (text) => {
      const user = userEvent.setup();
      renderAs('VIEWER', <DocumentsScreen />);
      await user.type(picker(), text);
      await user.click(apply());
      expect(await screen.findByText(ERROR)).toBeTruthy();
      await waitFor(() => expect(picker().getAttribute('aria-invalid')).toBe('true'));
      expect(nav.push).not.toHaveBeenCalled();
    },
  );

  it('WP-856 AC2 a partner id typed while the search fails still filters', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.click(picker());
    await user.paste(PASTED);
    await user.click(apply());
    await waitFor(() => expect(pushed().get('partnerId')).toBe(PASTED));
    expect(nav.push).toHaveBeenCalledTimes(1);
  });

  it('WP-856 AC1 once the search works again, Retry recovers and the name applies its id', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'Initech');
    await user.click(apply());
    await screen.findByText(ERROR);
    expect(nav.push).not.toHaveBeenCalled();
    answers.PartnerPickerSearch = working;
    await user.click(screen.getByRole('button', { name: 'Retry partner search' }));
    await waitFor(() => expect(screen.queryByText(ERROR)).toBeNull());
    expect(picker().getAttribute('aria-invalid')).toBeNull();
    await user.click(apply());
    await waitFor(() => expect(pushed().get('partnerId')).toBe('p3'));
  });

  it('WP-856 AC1 one quick retry rides out a single failure', async () => {
    let tries = 0;
    answers.PartnerPickerSearch = (v) => {
      tries += 1;
      if (tries === 1) throw new Error('rate limited');
      return working(v);
    };
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.type(picker(), 'Initech');
    await user.click(apply());
    await waitFor(() => expect(pushed().get('partnerId')).toBe('p3'));
    expect(screen.queryByText(ERROR)).toBeNull();
  });
});

describe('WP-856 URL state (AC2)', () => {
  it('WP-856 AC2 REQ-WEB-005 a partnerId in the URL shows the partner and filters the list', async () => {
    nav.search += '&partnerId=p1';
    renderAs('VIEWER', <DocumentsScreen />);
    await waitFor(() => expect(picker().value).toBe('GLOBEX · Globex Buyer'));
    expect(last('PartnerPickerPartner')).toEqual({ id: 'p1' });
    expect(last('ArtifactList')).toMatchObject({ filter: { partnerId: 'p1', kind: 'DOCUMENT' } });
  });

  it('WP-856 AC2 an id the console cannot name is shown as the id, with a hint', async () => {
    nav.search += `&partnerId=${PASTED}`;
    renderAs('VIEWER', <DocumentsScreen />);
    await waitFor(() => expect(last('PartnerPickerPartner')).toEqual({ id: PASTED }));
    expect(picker().value).toBe(PASTED);
    expect(await screen.findByText('Unknown partner id.')).toBeTruthy();
  });

  it('WP-856 AC2 a pasted id still filters', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await user.click(picker());
    await user.paste(PASTED);
    await user.click(apply());
    await waitFor(() => expect(pushed().get('partnerId')).toBe(PASTED));
  });

  it('WP-856 AC2 clearing the partner removes the filter from the URL', async () => {
    nav.search += '&partnerId=p1';
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    await waitFor(() => expect(picker().value).toBe('GLOBEX · Globex Buyer'));
    await user.clear(picker());
    await user.click(apply());
    expect(pushed().has('partnerId')).toBe(false);
  });
});

describe('WP-856 roles (AC4)', () => {
  it('WP-856 AC4 REQ-SEC-015 a partner-scoped member searches partners with the picker too', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />, true);
    await user.type(picker(), 'glob');
    expect(await screen.findByRole('option', { name: 'GLOBEX · Globex Buyer' })).toBeTruthy();
  });
});

describe('WP-856 keyboard and axe (AC5)', () => {
  it('WP-856 AC5 REQ-WEB-007 arrow keys move through matches, Enter picks, Escape closes', async () => {
    const user = userEvent.setup();
    renderAs('VIEWER', <DocumentsScreen />);
    const input = picker();
    await user.type(input, 'glob');
    await screen.findByRole('option', { name: 'GLOBAL · Global Foods' });
    expect(input.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    const active = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
    expect(active?.textContent).toBe('GLOBAL · Global Foods');
    expect(active?.getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Enter}');
    expect(input.value).toBe('GLOBAL · Global Foods');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(nav.push).not.toHaveBeenCalled();
    await user.type(input, 'x');
    await user.clear(input);
    await user.type(input, 'init');
    await screen.findByRole('option', { name: 'INITECH · Initech' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.value).toBe('init');
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`WP-856 AC5 REQ-WEB-007 axe finds no serious issue with the matches open (${theme})`, async () => {
      if (theme === 'dark') document.documentElement.classList.add('dark');
      const user = userEvent.setup();
      const { container } = renderAs('VIEWER', <DocumentsScreen />);
      await user.type(picker(), 'glob');
      await screen.findByRole('option', { name: 'GLOBEX · Globex Buyer' });
      await user.keyboard('{ArrowDown}');
      const result = await axe.run(container, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
        // happy-dom has no layout, so contrast is checked by the Playwright axe run.
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(result.passes.map((p) => p.id)).toEqual(
        expect.arrayContaining(['aria-required-children', 'aria-allowed-attr', 'label']),
      );
      const serious = result.violations.filter(
        (v) => v.impact === 'serious' || v.impact === 'critical',
      );
      expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
    });
  }
});

describe("WP-856 the partner page links to the partner's documents (AC3, AC4)", () => {
  const schemas = buildFormSchemas(createFormRegistry(), {
    envelopeProfileSettings: envelopeProfileSettingsSchema,
    partnerAttributes: partnerAttributesSchema,
  });
  const partner = {
    id: 'p/1',
    code: 'GLOBEX',
    name: 'Globex Buyer',
    isSelf: false,
    active: true,
    ackSlaMinutes: 60,
    archivedAt: null,
    attributes: {},
    identifiers: [],
    groups: [],
    envelopeProfiles: [],
  };
  const item = () => (
    <PartnerItem
      partner={partner}
      groups={[]}
      partnerSchema={schemas.partner}
      envelopeSchemas={schemas.envelope}
    />
  );

  it.each([
    ['VIEWER', false],
    ['OPERATOR', false],
    ['ADMIN', false],
    ['VIEWER', true],
  ] as const)(
    'WP-856 AC3 AC4 REQ-WEB-004 a %s (scoped %s) sees View documents, inbound and outbound',
    (role, scoped) => {
      renderAs(role, item(), scoped);
      const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
      expect(href('View documents')).toBe('/t/acme/documents?partnerId=p%2F1&range=30d');
      expect(href('View inbound files')).toBe('/t/acme/inbound?partnerId=p%2F1&range=30d');
      expect(href('View outbound files')).toBe('/t/acme/outbound?partnerId=p%2F1&range=30d');
    },
  );
});
