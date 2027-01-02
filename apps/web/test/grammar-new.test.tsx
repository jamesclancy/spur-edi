// @vitest-environment happy-dom
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL as NodeURL } from 'node:url';
import { parseGrammar } from '@spur/grammar';
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrammarList } from '../src/components/grammars/grammar-list';
import { TenantProviders } from '../src/components/providers';
import { blankGrammar } from '../src/lib/grammars/new-grammar';
import { OVERLAY_ID, overlayGrammar, PACK_ID, packGrammar } from './fixtures/grammars';

// WP-825: the grammar list's "New grammar" action (REQ-WEB-011, REQ-GRM-020) on the invented X12
// template fixtures of WP-114 (ADR-012, Q-007). The API is a stubbed fetch that records every
// request, so a test can show what left the browser.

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

// node:url's URL: a DOM test environment replaces the global one.
const FIXTURES = new NodeURL('../../../packages/test-fixtures/x12-templates/', import.meta.url);
const fixturePath = (name: string) => new NodeURL(`${name}/input.json`, FIXTURES).pathname;
const fixtureText = (name: string) => readFileSync(fixturePath(name), 'utf8');

const BIN = new NodeURL('../../cli/src/bin.ts', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'spur-web-wp825-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the real `spur grammar import-x12` on a fixture; its exit code, output and YAML file. */
function cli(name: string, extra: string[] = []) {
  const yamlPath = join(dir, name, 'grammar.yaml');
  const ran = spawnSync(
    process.execPath,
    [BIN, 'grammar', 'import-x12', fixturePath(name), '--out', yamlPath, ...extra],
    { encoding: 'utf8', timeout: 30_000 },
  );
  return { code: ran.status, out: ran.stdout, yamlPath };
}

const pack = packGrammar as Record<string, unknown> & { body: unknown };
const overlay = overlayGrammar as Record<string, unknown> & { body: Record<string, unknown> };
const LIST = [
  { ...pack, extends: null },
  { ...overlay, extends: { id: PACK_ID, messageType: 'ORDERS_D96A', version: 1 } },
];
const NEW_ID = '018f0000-0000-7000-8000-00000000b001';

type Request = { url: string; body: string };
type Op = { operationName: string; variables: Record<string, unknown> };
let requests: Request[] = [];
let saveErrors: { field: string[] | null; code: string; message: string }[] = [];
const ops = (): Op[] => requests.map((r) => JSON.parse(r.body) as Op);
const opNames = () => ops().map((o) => o.operationName);
const saves = () => ops().filter((o) => o.operationName === 'SaveGrammarDraft');

beforeEach(() => {
  requests = [];
  saveErrors = [];
  push.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), body: String(init.body) });
      const op = JSON.parse(String(init.body)) as Op;
      const data =
        op.operationName === 'GrammarList'
          ? { grammars: LIST }
          : op.operationName === 'GrammarEditor'
            ? {
                grammar:
                  { [PACK_ID]: pack, [OVERLAY_ID]: overlay }[String(op.variables.id)] ?? null,
              }
            : op.operationName === 'SaveGrammarDraft'
              ? {
                  saveGrammarDraft: {
                    grammar: saveErrors.length ? null : { id: NEW_ID, version: 1, status: 'DRAFT' },
                    errors: saveErrors,
                  },
                }
              : {};
      return new Response(JSON.stringify({ data }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderList(role: Role = 'DEVELOPER') {
  render(
    <TenantProviders tenant="acme" role={role}>
      <GrammarList />
    </TenantProviders>,
  );
  await screen.findByRole('link', { name: 'ORDERS_GLOBEX' });
}

async function openDialog() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'New grammar' }));
  const dialog = await screen.findByRole('dialog', { name: 'New grammar' });
  return { user, dialog };
}

async function chooseTemplate(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  name: string,
  text = fixtureText(name),
) {
  await user.click(within(dialog).getByRole('radio', { name: 'Import an X12 template' }));
  const file = new File([text], `${name}.json`, { type: 'application/json' });
  await user.upload(within(dialog).getByLabelText('X12 template (JSON)'), file);
}

describe('WP-825 New grammar action (REQ-WEB-011)', () => {
  it('AC1 REQ-WEB-011 a Developer creates a blank grammar and lands in the editor', async () => {
    await renderList('DEVELOPER');
    const { user, dialog } = await openDialog();
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Editype' }), 'CSV');
    await user.type(within(dialog).getByRole('textbox', { name: 'Message type' }), 'acme_new_v1');
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/t/acme/config/grammars/${NEW_ID}`));
    expect(saves()).toEqual([
      {
        operationName: 'SaveGrammarDraft',
        query: expect.any(String),
        variables: {
          input: {
            editype: 'CSV',
            messageType: 'acme_new_v1',
            body: blankGrammar('CSV', 'acme_new_v1'),
          },
        },
      },
    ]);
  });

  it('AC1 REQ-WEB-011 an Admin sees the action too', async () => {
    await renderList('ADMIN');
    expect(screen.getByRole('button', { name: 'New grammar' })).toBeTruthy();
  });

  it('AC1 REQ-WEB-011 shows the server message type error by the field and stays open', async () => {
    saveErrors = [
      { field: ['input', 'body', 'messageType'], code: 'GRAMMAR_INVALID', message: 'bad name' },
      {
        field: ['input', 'id'],
        code: 'CONFLICT',
        message: 'This message type already has a draft',
      },
    ];
    await renderList();
    const { user, dialog } = await openDialog();
    const input = within(dialog).getByRole('textbox', { name: 'Message type' });
    await user.type(input, 'x y');
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await within(dialog).findByText('GRAMMAR_INVALID: bad name');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog).getByRole('alert').textContent).toContain(
      'CONFLICT: This message type already has a draft (input.id)',
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('REQ-WEB-011 copies an overlay to a new message type and keeps its base', async () => {
    await renderList();
    const { user, dialog } = await openDialog();
    await user.click(within(dialog).getByRole('radio', { name: 'Copy of an existing grammar' }));
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Grammar to copy' }),
      OVERLAY_ID,
    );
    const name = within(dialog).getByRole('textbox', { name: 'Message type' }) as HTMLInputElement;
    expect(name.value).toBe('ORDERS_GLOBEX');
    await user.clear(name);
    await user.type(name, 'ORDERS_INITECH');
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(saves()[0]?.variables.input).toEqual({
      editype: 'EDIFACT',
      messageType: 'ORDERS_INITECH',
      extendsId: PACK_ID,
      body: { ...overlay.body, messageType: 'ORDERS_INITECH' },
    });
  });

  it('REQ-WEB-011 copies a shared pack as a grammar of its own', async () => {
    await renderList();
    const { user, dialog } = await openDialog();
    await user.click(within(dialog).getByRole('radio', { name: 'Copy of an existing grammar' }));
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Grammar to copy' }),
      PACK_ID,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(saves()[0]?.variables.input).toEqual({
      editype: 'EDIFACT',
      messageType: 'ORDERS_D96A',
      body: pack.body,
    });
  });

  it('AC2 REQ-GRM-020 an imported template saves the CLI body and uploads nothing', async () => {
    const name = 'valid-code-lists';
    const ran = cli(name);
    expect(ran.code).toBe(0);
    const cliGrammar = parseGrammar(readFileSync(ran.yamlPath, 'utf8'), 'yaml');

    await renderList();
    const before = requests.length;
    const { user, dialog } = await openDialog();
    await chooseTemplate(user, dialog, name);
    const status = await within(dialog).findByRole('status');
    expect(status.textContent).toContain('x12 ZZ_DEMO_INVOICE v2');
    expect(status.textContent).toContain('Code lists screen');
    // Parsing the file sent nothing.
    expect(requests.length).toBe(before);
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    // The template defines code lists, so the result step offers them first (WP-916).
    await user.click(await within(dialog).findByRole('button', { name: 'Open the draft' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/t/acme/config/grammars/${NEW_ID}`));

    const sent = requests.slice(before);
    expect(sent.map((r) => (JSON.parse(r.body) as Op).operationName)).toEqual([
      'SaveGrammarDraft',
      'GrammarList',
    ]);
    expect(sent.every((r) => r.url.endsWith('/api/graphql'))).toBe(true);
    expect(saves()[0]?.variables.input).toEqual({
      editype: 'X12',
      messageType: 'ZZ_DEMO_INVOICE',
      body: cliGrammar,
    });
    // The file's own text never travels: no request carries it.
    const fileText = fixtureText(name);
    expect(sent.some((r) => r.body.includes(fileText.slice(0, 200)))).toBe(false);
  });

  it('AC3 REQ-GRM-020 a broken template lists the CLI problems by row and saves nothing', async () => {
    const name = 'invalid-many-problems';
    const ran = cli(name, ['--json']);
    expect(ran.code).toBe(1);
    const expected = (
      JSON.parse(ran.out) as { problems: { row: number; field: string; message: string }[] }
    ).problems;
    expect(expected.length).toBeGreaterThan(1);

    await renderList();
    const { user, dialog } = await openDialog();
    await chooseTemplate(user, dialog, name);
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain(`The template has ${expected.length} problems`);
    const items = within(alert)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual(
      expected.map((p) => `Row ${p.row}${p.field ? `, field ${p.field}` : ''}: ${p.message}`),
    );
    const create = within(dialog).getByRole('button', {
      name: 'Create draft',
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    await user.click(create);
    expect(opNames()).not.toContain('SaveGrammarDraft');
  });

  it('AC3 REQ-GRM-020 a file that is not JSON shows its row and saves nothing', async () => {
    await renderList();
    const { user, dialog } = await openDialog();
    await chooseTemplate(user, dialog, 'broken', '{\n  "templateVersion": 1,\n  oops\n}\n');
    const alert = await within(dialog).findByRole('alert');
    expect(within(alert).getByRole('listitem').textContent).toMatch(/^Row 3: is not valid JSON/);
    expect(opNames()).not.toContain('SaveGrammarDraft');
  });

  it('AC3 REQ-GRM-020 refuses a CSV file and an oversized file before reading them', async () => {
    await renderList();
    const { user: opener, dialog } = await openDialog();
    // The picker accepts .json only; a file chosen anyway (drag and drop, "all files") still meets
    // the check.
    const user = opener.setup({ applyAccept: false });
    await user.click(within(dialog).getByRole('radio', { name: 'Import an X12 template' }));
    const picker = within(dialog).getByLabelText('X12 template (JSON)');
    await user.upload(picker, new File(['a,b'], 'set.csv', { type: 'text/csv' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Only the JSON template is supported',
    );
    const big = new File(['x'], 'big.json', { type: 'application/json' });
    Object.defineProperty(big, 'size', { value: 4 * 1024 * 1024 + 1 });
    await user.upload(picker, big);
    expect((await within(dialog).findByRole('alert')).textContent).toContain('larger than');
    expect(
      (within(dialog).getByRole('button', { name: 'Create draft' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`AC4 REQ-WEB-004 a ${role} does not see the action`, async () => {
      await renderList(role);
      expect(screen.queryByRole('button', { name: 'New grammar' })).toBeNull();
    });
  }
});

// WP-910 deliverable 3: the "New grammar" dialog links the getting-grammars guide, and its
// UN/EDIFACT import the browser import section of the walkthrough.
describe('WP-910 AC2 help links in the New grammar dialog', () => {
  it('WP-910 AC2 the dialog links the getting grammars guide and the EDIFACT import its section', async () => {
    await renderList();
    const { user, dialog } = await openDialog();
    const link = (name: RegExp) => within(dialog).getByRole('link', { name }).getAttribute('href');
    expect(link(/getting grammars/i)).toBe('/docs/grammars/index.html');
    await user.click(within(dialog).getByRole('radio', { name: 'Import a UN/EDIFACT directory' }));
    expect(link(/importing a UN\/EDIFACT directory/i)).toBe(
      '/docs/grammars/edifact.html#step-2-import-the-directory-in-the-console',
    );
  });
});
