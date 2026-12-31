// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import {
  createLimitsRule,
  createMockWorld,
  createStubContext,
  FIXTURE_IDS,
  schema,
  type World,
} from '@spur/graphql';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { graphql, parse, specifiedRules, validate } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeListItem, CodeListsScreen } from '../src/components/config/code-lists-screen';
import { GrammarList } from '../src/components/grammars/grammar-list';
import { NewGrammar } from '../src/components/grammars/new-grammar';
import { TenantProviders } from '../src/components/providers';
import { ConfigCodeListQuery, ConfigCodeListsQuery } from '../src/lib/code-list-documents';

// WP-916: the X12 import's result step saves the template's code lists too (REQ-CL-001,
// REQ-GRM-020). Every operation runs against the WP-008 mock API in process, validated with the
// API's depth and cost limits, so the Code lists screen then reads what the step saved. The
// template is the invented fixture of WP-114 (ADR-012).

const api = vi.hoisted(() => ({
  world: undefined as World | undefined,
  ops: [] as { name: string; variables: Record<string, unknown> }[],
  /** Codes whose `upsertCodeList` the API answers with an error. */
  failCodes: new Set<string>(),
}));

async function execute(doc: { toString(): string }, variables: unknown): Promise<unknown> {
  const source = doc.toString();
  const errors = validate(schema, parse(source), [...specifiedRules, createLimitsRule()]);
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join('; '));
  const vars = (variables ?? {}) as Record<string, unknown>;
  const name = /\b(?:query|mutation)\s+(\w+)/.exec(source)?.[1] ?? '?';
  api.ops.push({ name, variables: vars });
  const code = (vars.input as { code?: string } | undefined)?.code;
  if (name === 'UpsertCodeList' && code !== undefined && api.failCodes.has(code)) {
    return {
      upsertCodeList: {
        codeList: null,
        errors: [{ field: ['input'], code: 'INTERNAL', message: 'The store is unavailable' }],
      },
    };
  }
  const result = await graphql({
    schema,
    source,
    variableValues: vars,
    contextValue: createStubContext(api.world),
  });
  if (result.errors) throw new Error(result.errors.map((e) => e.message).join('; '));
  return result.data;
}

vi.mock('../src/components/client-graphql', () => ({
  clientQuery: (doc: { toString(): string }, _tenant: string, variables: unknown) =>
    execute(doc, variables),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/t/acme/config/grammars',
  useSearchParams: () => new URLSearchParams(),
}));

const FIXTURE = new NodeURL(
  '../../../packages/test-fixtures/x12-templates/valid-code-lists/input.json',
  import.meta.url,
);
const TEMPLATE = readFileSync(FIXTURE.pathname, 'utf8');
const acme = FIXTURE_IDS.tenant[0] as string;
const DEVELOPER: Role = 'DEVELOPER';
const tenantLists = () => api.world?.data[acme]?.codeLists ?? [];
const opNames = () => api.ops.map((o) => o.name);

beforeEach(() => {
  api.world = createMockWorld();
  api.ops = [];
  api.failCodes.clear();
  push.mockReset();
});

afterEach(cleanup);

async function importAndSave(role: Role = 'DEVELOPER', direct = false) {
  render(
    <TenantProviders tenant="acme" role={role}>
      {direct ? <NewGrammar grammars={[]} /> : <GrammarList />}
    </TenantProviders>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'New grammar' }));
  const dialog = await screen.findByRole('dialog', { name: 'New grammar' });
  await user.click(within(dialog).getByRole('radio', { name: 'Import an X12 template' }));
  await user.upload(
    within(dialog).getByLabelText('X12 template (JSON)'),
    new File([TEMPLATE], 'demo.json', { type: 'application/json' }),
  );
  await within(dialog).findByText(/Ready: x12 ZZ_DEMO_INVOICE/);
  await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
  await within(dialog).findByText(/Draft saved: x12 ZZ_DEMO_INVOICE/);
  return { user, dialog };
}

const results = (dialog: HTMLElement) =>
  within(within(dialog).getByRole('list', { name: 'Code list results' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);

const seed = (code: string, entries: { key: string; meaning: string }[]) =>
  tenantLists().push({
    id: `018f0000-0000-7000-8000-0000000c1${tenantLists().length}00`,
    code,
    name: 'Seeded demo list (invented)',
    columns: ['meaning'],
    updatedAt: '2026-12-01T10:00:00.000Z',
    entries: entries.map(({ key, meaning }) => ({ key, values: { meaning } })),
  });

describe('WP-916 saving an X12 import’s code lists (REQ-CL-001)', () => {
  it('AC1 REQ-CL-001 saves the draft and both lists; the Code lists screen shows them with entries', async () => {
    const { user, dialog } = await importAndSave();
    expect(push).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Also save 2 code lists' }));
    await waitFor(() =>
      expect(results(dialog)).toEqual([
        'zz_demo_currency: created with 2 entries.',
        'zz_demo_line_kind: created with 2 entries.',
      ]),
    );
    expect(opNames().filter((n) => n === 'SaveGrammarDraft')).toHaveLength(1);
    expect(opNames().filter((n) => n === 'UpsertCodeList')).toHaveLength(2);
    cleanup();

    // The Code lists screen, as its server page loads it.
    const { codeLists } = (await execute(ConfigCodeListsQuery, {})) as {
      codeLists: Parameters<typeof CodeListsScreen>[0]['lists'];
    };
    render(
      <TenantProviders tenant="acme" role={DEVELOPER}>
        <CodeListsScreen lists={codeLists} />
      </TenantProviders>,
    );
    expect(screen.getByText('zz_demo_currency')).toBeTruthy();
    expect(screen.getByText('zz_demo_line_kind')).toBeTruthy();
    cleanup();

    const currency = codeLists.find((l) => l.code === 'zz_demo_currency');
    const item = (await execute(ConfigCodeListQuery, { id: currency?.id, first: 50 })) as {
      codeList: Parameters<typeof CodeListItem>[0]['list'] & {
        entries: { edges: { node: { key: string; values: unknown } }[]; pageInfo: never };
      };
    };
    render(
      <TenantProviders tenant="acme" role={DEVELOPER}>
        <CodeListItem
          list={item.codeList}
          entries={item.codeList.entries.edges.map((e) => e.node) as never}
          pageInfo={item.codeList.entries.pageInfo}
        />
      </TenantProviders>,
    );
    for (const text of ['ZEU', 'Demo unit euro', 'ZUD', 'Demo unit dollar']) {
      expect(screen.getByText(text)).toBeTruthy();
    }
  });

  it('AC1 REQ-WEB-011 "Open the draft" opens the editor on the saved draft', async () => {
    const { user, dialog } = await importAndSave();
    await user.click(within(dialog).getByRole('button', { name: 'Open the draft' }));
    expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/t\/acme\/config\/grammars\/.+/));
    expect(opNames()).not.toContain('UpsertCodeList');
  });

  it('AC2 REQ-CL-001 an existing list is kept unless the user picks replace; skip leaves it too', async () => {
    seed('zz_demo_currency', [{ key: 'ZEU', meaning: 'Old euro' }]);
    seed('zz_demo_line_kind', [{ key: 'X', meaning: 'Old kind' }]);
    const before = structuredClone(tenantLists());
    const { user, dialog } = await importAndSave();
    await user.click(within(dialog).getByRole('button', { name: 'Also save 2 code lists' }));
    const currency = await within(dialog).findByRole('group', { name: /zz_demo_currency/ });
    expect(currency.textContent).toContain('2 entries differ');
    const kind = within(dialog).getByRole('group', { name: /zz_demo_line_kind/ });
    expect(kind.textContent).toContain('3 entries differ');
    // Keep is the default.
    expect(
      (within(currency).getByRole('radio', { name: 'Keep the existing list' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(opNames()).not.toContain('UpsertCodeList');
    await user.click(within(kind).getByRole('radio', { name: 'Skip' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save code lists' }));
    await waitFor(() =>
      expect(results(dialog)).toEqual([
        'zz_demo_currency: the existing list was kept as it was.',
        'zz_demo_line_kind: skipped; nothing was saved.',
      ]),
    );
    expect(opNames()).not.toContain('UpsertCodeList');
    expect(tenantLists()).toEqual(before);
  });

  it('AC2 REQ-CL-001 replace changes the existing list in place', async () => {
    seed('zz_demo_currency', [{ key: 'ZEU', meaning: 'Old euro' }]);
    const { user, dialog } = await importAndSave();
    await user.click(within(dialog).getByRole('button', { name: 'Also save 2 code lists' }));
    const currency = await within(dialog).findByRole('group', { name: /zz_demo_currency/ });
    await user.click(
      within(currency).getByRole('radio', { name: 'Replace it with the imported list' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Save code lists' }));
    await waitFor(() =>
      expect(results(dialog)).toEqual([
        'zz_demo_currency: replaced; it now has 2 entries.',
        'zz_demo_line_kind: created with 2 entries.',
      ]),
    );
    const lists = tenantLists().filter((l) => l.code === 'zz_demo_currency');
    expect(lists).toHaveLength(1);
    expect(lists[0]?.name).toBe('Demo currency (invented)');
    expect(lists[0]?.entries.map((e) => e.key)).toEqual(['ZEU', 'ZUD']);
  });

  it('AC3 REQ-CL-001 a failed list is reported, the other saved; running again adds no duplicates', async () => {
    api.failCodes.add('zz_demo_currency');
    const { user, dialog } = await importAndSave();
    await user.click(within(dialog).getByRole('button', { name: 'Also save 2 code lists' }));
    await waitFor(() =>
      expect(results(dialog)).toEqual([
        'zz_demo_currency: not saved. INTERNAL: The store is unavailable',
        'zz_demo_line_kind: created with 2 entries.',
      ]),
    );
    expect(within(dialog).getByRole('alert').textContent).toContain('1 code list was not saved');

    api.failCodes.clear();
    await user.click(within(dialog).getByRole('button', { name: 'Run again' }));
    await waitFor(() =>
      expect(results(dialog)).toEqual([
        'zz_demo_currency: created with 2 entries.',
        'zz_demo_line_kind: already saved with the same entries.',
      ]),
    );
    const codes = tenantLists().map((l) => l.code);
    expect(codes.filter((c) => c === 'zz_demo_line_kind')).toHaveLength(1);
    expect(codes.filter((c) => c === 'zz_demo_currency')).toHaveLength(1);
    expect(within(dialog).queryByRole('button', { name: 'Run again' })).toBeNull();
  });

  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`AC4 REQ-WEB-004 a ${role} is not offered the code lists`, async () => {
      // The grammar list hides "New grammar" from this role; the step hides its option as well.
      const { dialog } = await importAndSave(role, true);
      expect(within(dialog).queryByRole('button', { name: /Also save/ })).toBeNull();
      expect(within(dialog).getByText(/create them on the Code lists screen/)).toBeTruthy();
    });
  }
});
