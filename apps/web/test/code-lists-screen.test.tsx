// @vitest-environment happy-dom
import type { Role } from '@spur/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeListItem, CodeListsScreen } from '../src/components/config/code-lists-screen';
import { TenantProviders } from '../src/components/providers';
import {
  applyEntryChange,
  type CodeListEntry,
  type CodeListRow,
  codeListCsv,
  ENTRY_GONE_MESSAGE,
  loadAllEntries,
  MAX_ROW_SAVE_ENTRIES,
} from '../src/lib/code-lists';
import { operationName } from '../src/lib/graphql';
import './routing-fixture';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/t/acme/config/code-lists',
  useSearchParams: () => new URLSearchParams(),
}));

type Responder = unknown | ((variables: Record<string, unknown>) => unknown);
const calls: { op: string | undefined; variables: Record<string, unknown> }[] = [];
let responses: Record<string, Responder> = {};
vi.mock('../src/components/client-graphql', () => ({
  clientQuery: vi.fn(
    async (doc: { toString(): string }, _tenant: string, variables: Record<string, unknown>) => {
      const op = operationName(doc);
      calls.push({ op, variables });
      const r = responses[op ?? ''];
      return typeof r === 'function' ? r(variables) : r;
    },
  ),
}));

const uom: CodeListRow = {
  archivedAt: null,
  id: 'cl-1',
  code: 'UOM',
  name: 'Units of measure',
  columns: ['x12', 'edifact'],
  updatedAt: '2026-12-01T10:00:00Z',
};
// 250 entries: more than one page of the largest page size, so every save and export pages.
const all: CodeListEntry[] = Array.from({ length: 250 }, (_, i) => ({
  key: `K${String(i).padStart(3, '0')}`,
  values: { x12: `X${i}`, edifact: i === 7 ? 'with, "comma"' : `E${i}` },
}));

/** `codeList(id) { entries }` over `all`, paged by `first` and an index cursor. */
function codeListPages(variables: Record<string, unknown>) {
  const first = Number(variables.first ?? 50);
  const start = variables.after ? Number(variables.after) : 0;
  const slice = all.slice(start, start + first);
  const end = start + slice.length;
  return {
    codeList: {
      ...uom,
      entries: {
        pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
        edges: slice.map((node) => ({ node })),
      },
    },
  };
}

const puts: { url: string; init: RequestInit }[] = [];
let blobs: Blob[] = [];
beforeEach(() => {
  calls.length = 0;
  puts.length = 0;
  blobs = [];
  refresh.mockClear();
  responses = {
    UpsertCodeList: { upsertCodeList: { codeList: { id: 'cl-1' }, errors: [] } },
    ConfigCodeList: codeListPages,
    CreateConfigUpload: {
      createUpload: {
        uploadKey: 'uploads/CODE_LIST_CSV/u1',
        url: 'https://payloads.mock.invalid/u1',
        headers: { 'content-type': 'text/csv' },
      },
    },
    ImportCodeListCsv: { importCodeListCsv: { codeList: { id: 'cl-1' }, errors: [] } },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      puts.push({ url, init });
      return new Response(null, { status: 200 });
    }),
  );
  URL.createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return 'blob:export';
  });
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (role: Role, node: React.ReactNode) =>
  render(
    <TenantProviders tenant="acme" role={role}>
      {node}
    </TenantProviders>,
  );

const item = (role: Role) =>
  wrap(
    role,
    <CodeListItem
      list={uom}
      entries={all.slice(0, 3)}
      pageInfo={{ hasNextPage: true, endCursor: '3' }}
    />,
  );

/** Disabled itself or inside a disabled fieldset (happy-dom does not apply `:disabled` there). */
const isDisabled = (el: HTMLElement) =>
  (el as HTMLInputElement).disabled || el.closest('fieldset[disabled]') !== null;

const upserts = () => calls.filter((c) => c.op === 'UpsertCodeList');

describe('REQ-CL-001 code list helpers', () => {
  it('REQ-CL-001 csv has the key and columns as header and quotes per RFC 4180', () => {
    expect(
      codeListCsv(
        ['a', 'b'],
        [
          { key: 'K1', values: { a: '1', b: 'x,"y"' } },
          { key: 'K2', values: { a: 'line\nbreak' } },
        ],
      ),
    ).toBe('key,a,b\r\nK1,1,"x,""y"""\r\nK2,"line\nbreak",\r\n');
  });

  it('REQ-CL-001 every page of entries is loaded', async () => {
    const pages = await loadAllEntries(async (after) => {
      const { edges, pageInfo } = codeListPages({ first: 100, after }).codeList.entries;
      return { entries: edges.map((e) => e.node), pageInfo, updatedAt: uom.updatedAt };
    });
    expect(pages).toEqual(all);
  });

  it('REQ-CL-001 a cursor that does not advance refuses the read instead of returning part', async () => {
    let n = 0;
    const stuck = vi.fn(async () => ({
      entries: [all[n++] as CodeListEntry],
      pageInfo: { hasNextPage: true, endCursor: 'same' },
    }));
    await expect(loadAllEntries(stuck)).rejects.toThrow(/could not be read completely/);
    expect(stuck).toHaveBeenCalledTimes(2);
    const noCursor = async () => ({
      entries: all.slice(0, 1),
      pageInfo: { hasNextPage: true, endCursor: null },
    });
    await expect(loadAllEntries(noCursor)).rejects.toThrow(/could not be read completely/);
  });

  it('REQ-CL-001 a list that changes between page reads is refused', async () => {
    const pageOf = (after: string | null, updatedAt: string) => {
      const { edges, pageInfo } = codeListPages({ first: 200, after }).codeList.entries;
      return { entries: edges.map((e) => e.node), pageInfo, updatedAt };
    };
    await expect(
      loadAllEntries(async (after) =>
        pageOf(after, after ? '2026-12-22T00:00:00Z' : uom.updatedAt),
      ),
    ).rejects.toThrow(
      'The code list changed while it was being read. Reload the page and try again.',
    );
  });

  it('REQ-CL-001 a key read twice across pages is refused', async () => {
    const pages = [all.slice(0, 2), all.slice(1, 3)];
    await expect(
      loadAllEntries(async (after) => ({
        entries: pages[after ? 1 : 0] ?? [],
        pageInfo: { hasNextPage: !after, endCursor: '2' },
      })),
    ).rejects.toThrow('The key K001 was read twice');
  });

  it('REQ-CL-001 a row save above the size cap is refused and points to csv import', async () => {
    await expect(
      loadAllEntries(async () => ({ entries: all.slice(0, 3), pageInfo: { hasNextPage: false } }), {
        maxEntries: 2,
      }),
    ).rejects.toThrow(/at most 2 entries\. Use CSV import \(merge\)/);
    expect(MAX_ROW_SAVE_ENTRIES).toBe(10_000);
  });

  it('REQ-CL-001 a change to an entry that is gone is refused', () => {
    const entries = all.slice(0, 2);
    const gone = { error: ENTRY_GONE_MESSAGE };
    expect(
      applyEntryChange(entries, {
        kind: 'put',
        entry: { key: 'K009', values: {} },
        originalKey: 'K009',
      }),
    ).toEqual(gone);
    expect(applyEntryChange(entries, { kind: 'remove', key: 'K009' })).toEqual(gone);
  });

  it('REQ-CL-001 a row change refuses a key another entry has', () => {
    const entries = all.slice(0, 2);
    expect(applyEntryChange(entries, { kind: 'put', entry: { key: 'K001', values: {} } })).toEqual({
      error: 'Another entry already has the key K001',
    });
    expect(
      applyEntryChange(entries, {
        kind: 'put',
        entry: { key: 'K000', values: { x12: 'new' } },
        originalKey: 'K000',
      }),
    ).toEqual({ entries: [{ key: 'K000', values: { x12: 'new' } }, entries[1]] });
  });
});

describe('Code lists (AC4)', () => {
  it('REQ-CL-001 AC4 a code list is created through upsertCodeList with its columns', async () => {
    wrap('DEVELOPER', <CodeListsScreen lists={[uom]} />);
    const user = userEvent.setup();
    expect(screen.getByRole('link', { name: 'UOM' }).getAttribute('href')).toBe(
      '/t/acme/config/code-lists/cl-1',
    );
    await user.click(screen.getByRole('button', { name: 'New code list' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText(/^Code/), 'COUNTRY');
    await user.type(dialog.getByLabelText(/^Name/), 'Countries');
    await user.click(dialog.getByRole('button', { name: 'Add columns' }));
    await user.type(dialog.getByLabelText(/^Columns 1/), 'iso3');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(upserts()).toHaveLength(1));
    expect(upserts()[0]?.variables).toEqual({
      input: { code: 'COUNTRY', name: 'Countries', columns: ['iso3'], id: undefined },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
  });

  it('REQ-CL-001 AC4 editing one entry saves every entry from all pages with the change', async () => {
    item('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit entry K001' }));
    const dialog = within(screen.getByRole('dialog'));
    expect((dialog.getByLabelText(/^edifact/) as HTMLInputElement).value).toBe('E1');
    await user.clear(dialog.getByLabelText(/^edifact/));
    await user.type(dialog.getByLabelText(/^edifact/), 'PCE');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(upserts()).toHaveLength(1));
    const input = upserts()[0]?.variables.input as { entries: CodeListEntry[] };
    expect(input).toMatchObject({ id: 'cl-1', code: 'UOM', columns: ['x12', 'edifact'] });
    expect(input.entries).toHaveLength(250);
    expect(input.entries[1]).toEqual({ key: 'K001', values: { x12: 'X1', edifact: 'PCE' } });
    expect(input.entries.slice(2)).toEqual(all.slice(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('REQ-CL-001 AC4 a new entry with a used key is refused on the key field', async () => {
    item('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add entry' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText(/^Key/), 'K200');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByText('Another entry already has the key K200')).toBeTruthy();
    expect(dialog.getByLabelText(/^Key/).getAttribute('aria-invalid')).toBe('true');
    expect(upserts()).toHaveLength(0);
  });

  it('REQ-CL-001 AC4 removing an entry sends every other entry', async () => {
    item('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove entry K002' }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove K002' }),
    );
    await waitFor(() => expect(upserts()).toHaveLength(1));
    const input = upserts()[0]?.variables.input as { entries: CodeListEntry[] };
    expect(input.entries).toEqual(all.filter((e) => e.key !== 'K002'));
  });
});

describe('Code list row saves refuse an incomplete or stale read (AC4, AC11)', () => {
  /** Pages over `entries`, with `hook` able to change any page's answer. */
  const pagesWith =
    (hook: (page: ReturnType<typeof codeListPages>, after: unknown) => unknown) =>
    (variables: Record<string, unknown>) =>
      hook(codeListPages(variables), variables.after);

  const editK001 = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit entry K001' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    return dialog;
  };
  const alertText = async (dialog: ReturnType<typeof within>, text: string) =>
    waitFor(() =>
      expect(
        dialog
          .getAllByRole('alert')
          .map((a: HTMLElement) => a.textContent)
          .join(' '),
      ).toContain(text),
    );

  it('REQ-CL-001 a stuck cursor during a row save sends nothing and shows an error', async () => {
    responses.ConfigCodeList = pagesWith((page, after) => {
      if (after) page.codeList.entries.pageInfo = { hasNextPage: true, endCursor: String(after) };
      return page;
    });
    item('DEVELOPER');
    const dialog = await editK001();
    await alertText(dialog, 'Nothing was saved. The code list could not be read completely');
    expect(upserts()).toHaveLength(0);
  });

  it('REQ-CL-001 an edit to an entry someone else removed is refused, not reported as saved', async () => {
    responses.ConfigCodeList = pagesWith((page) => {
      page.codeList.entries.edges = page.codeList.entries.edges.filter(
        (e) => e.node.key !== 'K001',
      );
      return page;
    });
    item('DEVELOPER');
    const dialog = await editK001();
    await alertText(dialog, ENTRY_GONE_MESSAGE);
    expect(upserts()).toHaveLength(0);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('REQ-WEB-007 a failed page read during an edit or a removal is announced and sends nothing', async () => {
    responses.ConfigCodeList = pagesWith((page, after) => {
      if (after) throw new Error('Network error');
      return page;
    });
    item('DEVELOPER');
    const dialog = await editK001();
    await alertText(dialog, 'Nothing was saved. Network error');
    await userEvent.setup().keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove entry K002' }));
    const remove = within(screen.getByRole('dialog'));
    await user.click(remove.getByRole('button', { name: 'Remove K002' }));
    await alertText(remove, 'Nothing was saved. Network error');
    expect(upserts()).toHaveLength(0);
  });

  it('REQ-CL-001 a list changed between page reads is refused with a reload hint', async () => {
    responses.ConfigCodeList = pagesWith((page, after) => {
      if (after) page.codeList.updatedAt = '2026-12-22T09:00:00Z';
      return page;
    });
    item('DEVELOPER');
    const dialog = await editK001();
    await alertText(dialog, 'The code list changed while it was being read. Reload the page');
    expect(upserts()).toHaveLength(0);
  });

  it('REQ-CL-001 csv export refuses a stuck cursor instead of writing a short file', async () => {
    responses.ConfigCodeList = pagesWith((page, after) => {
      if (after) page.codeList.entries.pageInfo = { hasNextPage: true, endCursor: String(after) };
      return page;
    });
    item('DEVELOPER');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Export CSV' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /^Nothing was exported\. The code list could not be read completely/,
    );
    expect(blobs).toHaveLength(0);
  });
});

describe('Code list CSV import and export (AC8)', () => {
  for (const mode of ['MERGE', 'REPLACE'] as const) {
    it(`REQ-CL-001 AC8 csv import in ${mode} mode calls importCodeListCsv with the uploaded key`, async () => {
      item('DEVELOPER');
      const user = userEvent.setup();
      const file = new File(['key,x12,edifact\r\nBX,BX,BX\r\n'], 'uom.csv', { type: 'text/csv' });
      await user.upload(screen.getByLabelText('CSV file'), file);
      if (mode === 'REPLACE') await user.click(screen.getByLabelText('Replace all entries'));
      await user.click(screen.getByRole('button', { name: 'Upload and import' }));
      expect(await screen.findByText(`Imported uom.csv (${mode.toLowerCase()})`)).toBeTruthy();
      expect(calls.find((c) => c.op === 'CreateConfigUpload')?.variables).toEqual({
        purpose: 'CODE_LIST_CSV',
        filename: 'uom.csv',
      });
      expect(puts).toHaveLength(1);
      expect(puts[0]?.url).toBe('https://payloads.mock.invalid/u1');
      expect(puts[0]?.init).toMatchObject({ method: 'PUT', body: file });
      expect(calls.find((c) => c.op === 'ImportCodeListCsv')?.variables).toEqual({
        codeListId: 'cl-1',
        uploadKey: 'uploads/CODE_LIST_CSV/u1',
        mode,
      });
      expect(refresh).toHaveBeenCalled();
    });
  }

  it('REQ-CL-001 AC8 an import error is announced', async () => {
    responses.ImportCodeListCsv = {
      importCodeListCsv: {
        codeList: null,
        errors: [{ field: ['uploadKey'], code: 'CONFIG_INVALID', message: 'Row 3 has 4 fields' }],
      },
    };
    item('DEVELOPER');
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('CSV file'), new File(['k'], 'bad.csv'));
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    await waitFor(() =>
      expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain(
        'Row 3 has 4 fields',
      ),
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it('REQ-CL-001 code list csv export holds every entry', async () => {
    item('DEVELOPER');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    const lines = (await blobs[0]?.text())?.split('\r\n') ?? [];
    expect(lines[0]).toBe('key,x12,edifact');
    expect(lines.slice(1, -1)).toHaveLength(250);
    expect(lines[8]).toBe('K007,X7,"with, ""comma"""');
    expect(lines.at(-1)).toBe('');
    expect(calls.filter((c) => c.op === 'ConfigCodeList').map((c) => c.variables.after)).toEqual([
      null,
      '200',
    ]);
  });
});

describe('Code lists read-only below Developer (AC10, AC12)', () => {
  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`REQ-WEB-004 AC10 ${role.toLowerCase()} sees code lists without edit controls`, async () => {
      wrap(role, <CodeListsScreen lists={[uom]} />);
      expect(screen.queryByRole('button', { name: 'New code list' })).toBeNull();
      await userEvent.setup().click(screen.getByRole('button', { name: 'View UOM' }));
      const dialog = within(screen.getByRole('dialog'));
      expect(isDisabled(dialog.getByLabelText(/^Code/))).toBe(true);
      expect(dialog.queryByRole('button', { name: 'Save' })).toBeNull();
    });

    it(`REQ-WEB-004 AC12 ${role.toLowerCase()} sees the code list item page read-only`, () => {
      item(role);
      expect(screen.getByRole('heading', { level: 1, name: 'Code list UOM' })).toBeTruthy();
      expect(screen.getByRole('cell', { name: 'E1' })).toBeTruthy();
      expect(isDisabled(screen.getByLabelText(/^Name/))).toBe(true);
      for (const name of [/Save/, /Add entry/, /Edit entry/, /Remove entry/, /Upload and import/]) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(screen.queryByLabelText('CSV file')).toBeNull();
    });
  }

  it('REQ-WEB-004 AC12 a developer can edit on the code list item page', () => {
    item('DEVELOPER');
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).value).toBe('Units of measure');
    expect(isDisabled(screen.getByLabelText(/^Name/))).toBe(false);
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit entry K000' })).toBeTruthy();
  });
});
