// @vitest-environment happy-dom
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
import axe from 'axe-core';
import { graphql, parse, specifiedRules, validate } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GrammarList } from '../src/components/grammars/grammar-list';
import { TenantProviders } from '../src/components/providers';
import { readDirectory } from '../src/lib/grammars/edifact/read';
import {
  archiveOf,
  exe,
  fixtureMembers,
  nested,
  release99Z,
  split,
  zip,
} from './edifact-zip-helpers';

// WP-918: "New grammar" imports a UN/EDIFACT directory in the browser (REQ-WEB-011, REQ-GRM-021,
// REQ-CL-001). Every operation runs against the WP-008 mock API in process, validated with the
// API's depth and cost limits. The directory reader runs in process in place of its worker (the
// worker itself is WP-917's test). Every zip is built here from the shared parser's invented
// fixture texts (Q-1095, AC6); none is committed.

const api = vi.hoisted(() => ({
  world: undefined as World | undefined,
  ops: [] as { name: string; source: string; variables: Record<string, unknown> }[],
  /** When set, a directory read waits for it, as a slow worker would (WP-918b). */
  gate: null as Promise<void> | null,
}));

async function execute(doc: { toString(): string }, variables: unknown): Promise<unknown> {
  const source = doc.toString();
  const errors = validate(schema, parse(source), [...specifiedRules, createLimitsRule()]);
  if (errors.length > 0) throw new Error(errors.map((e) => e.message).join('; '));
  const vars = (variables ?? {}) as Record<string, unknown>;
  const name = /\b(?:query|mutation)\s+(\w+)/.exec(source)?.[1] ?? '?';
  api.ops.push({ name, source, variables: vars });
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

// The worker's reader, in process: the same read and build the worker runs (WP-917).
vi.mock('../src/lib/grammars/edifact/client', () => ({
  createDirectoryReader: () => {
    let session: Awaited<ReturnType<typeof readDirectory>>['session'];
    return {
      async read(files: readonly File[], choices?: Record<string, unknown>) {
        const picked = await Promise.all(
          files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
        );
        if (api.gate) await api.gate;
        const result = await readDirectory(picked, choices === undefined ? {} : { choices });
        session = result.session;
        return result.read;
      },
      async build(messageType: string) {
        if (!session) throw new Error('no directory has been read yet');
        return session.build(messageType);
      },
      dispose() {
        session = undefined;
      },
    };
  },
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

const acme = FIXTURE_IDS.tenant[0] as string;
const OPTION = 'Import a UN/EDIFACT directory';
const FILES = 'UN/EDIFACT directory files';
const mutations = () => api.ops.filter((o) => o.source.trimStart().startsWith('mutation'));
const zipFile = (name: string, bytes: Uint8Array) =>
  new File([bytes as Uint8Array<ArrayBuffer>], name, { type: 'application/zip' });
const trZip = () => zip(nested(fixtureMembers('D96A'), archiveOf));

beforeEach(() => {
  api.world = createMockWorld();
  api.ops = [];
  api.gate = null;
  push.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openImport(role: Role = 'DEVELOPER') {
  render(
    <TenantProviders tenant="acme" role={role}>
      <GrammarList />
    </TenantProviders>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'New grammar' }));
  const dialog = await screen.findByRole('dialog', { name: 'New grammar' });
  await user.click(within(dialog).getByRole('radio', { name: OPTION }));
  return { user, dialog };
}

/**
 * How long a step that follows async work (the reader, the mock API) may take to appear. The
 * worker's result can arrive late under CI coverage load, so every such element is awaited with
 * `findBy` and this timeout, never read at once with `getBy` (WP-918b).
 */
const WAIT = { timeout: 10_000 };

/** The message picker, once the directory read has produced it. */
const messagePicker = (dialog: HTMLElement) =>
  within(dialog).findByRole('group', { name: 'Message type' }, WAIT);

const messageRadio = async (dialog: HTMLElement, name: RegExp) =>
  within(await messagePicker(dialog)).findByRole('radio', { name }, WAIT);

/** A button that appears after async work. */
const button = (root: HTMLElement, name: string) =>
  within(root).findByRole('button', { name }, WAIT);

/** Tabs forward until `target` has the focus, as a keyboard user would. */
async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  for (let i = 0; i < 40 && document.activeElement !== target; i++) await user.tab();
  expect(document.activeElement).toBe(target);
}

describe('WP-918 importing a UN/EDIFACT directory in the New grammar dialog', () => {
  it('WP-918 AC1 AC5 REQ-GRM-011 REQ-CL-002 saves the chosen message and its code lists; only those leave the browser', async () => {
    const fetchSpy = vi.fn();
    const xhrSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('XMLHttpRequest', xhrSpy);
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('tr.zip', trZip()));
    await user.click(await messageRadio(dialog, /^ZZMINI/));
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await within(dialog).findByText('Draft saved: edifact ZZMINI_D96A v1.', undefined, WAIT);
    await user.click(await button(dialog, 'Also save 4 code lists'));
    const results = await within(dialog).findByRole('list', { name: 'Code list results' }, WAIT);
    expect(
      within(results)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'edifact_0051: created with 1 entry.',
      'edifact_0065: created with 2 entries.',
      'edifact_9001: created with 4 entries.',
      'edifact_9004: created with 2 entries.',
    ]);
    await user.click(await button(dialog, 'Open the draft'));
    const saved = api.world?.data[acme]?.grammars.find((g) => g.messageType === 'ZZMINI_D96A');
    expect(saved).toMatchObject({ editype: 'edifact', shared: false, status: 'draft' });
    expect(push).toHaveBeenCalledWith(`/t/acme/config/grammars/${saved?.id}`);

    // AC5: the grammar and code list mutations alone, with the chosen message's content.
    const { session } = await readDirectory([{ name: 'tr.zip', bytes: trZip() }]);
    const built = session?.build('ZZMINI_D96A');
    expect(mutations().map((m) => m.name)).toEqual([
      'SaveGrammarDraft',
      'UpsertCodeList',
      'UpsertCodeList',
      'UpsertCodeList',
      'UpsertCodeList',
    ]);
    expect(mutations()[0]?.variables.input).toEqual({
      editype: 'EDIFACT',
      messageType: 'ZZMINI_D96A',
      body: JSON.parse(built?.grammar ?? ''),
    });
    const sent = JSON.stringify(api.ops.map((o) => o.variables));
    for (const other of [
      'ZZTEST_D96A',
      'UN/EDIFACT ZZTEST',
      'tr.zip',
      'TRSD',
      'D422',
      'UNSL.96A',
      'MESSAGES.ZIP',
      'PK',
    ])
      expect(sent).not.toContain(other);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });

  it('WP-918b the message picker appears once a slow directory read returns', async () => {
    let release = () => {};
    api.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('tr.zip', trZip()));
    expect((await within(dialog).findByRole('status', {}, WAIT)).textContent).toMatch(
      /Reading 1 file/,
    );
    expect(within(dialog).queryByRole('group', { name: 'Message type' })).toBeNull();
    release();
    expect(((await messageRadio(dialog, /^ZZMINI/)) as HTMLInputElement).disabled).toBe(false);
  });

  it('WP-918 AC3 Q-1117 skipped messages show their missing segments and cannot be picked', async () => {
    const members = fixtureMembers('D96A', (name, text) =>
      name.startsWith('ZZMINI')
        ? text.replace(
            '0020   WGT Widget details',
            `0015   ${'UGH Group start'.padEnd(46)}C   1\n0020   WGT Widget details`,
          )
        : text,
    );
    const { user, dialog } = await openImport();
    await user.upload(
      within(dialog).getByLabelText(FILES),
      zipFile('tr.zip', zip(nested(members, archiveOf))),
    );
    const skipped = await messageRadio(dialog, /^ZZMINI/);
    expect((skipped as HTMLInputElement).disabled).toBe(true);
    expect(skipped.closest('label')?.textContent).toMatch(/skipped: no file defines UGH/);
    await user.click(skipped);
    expect((skipped as HTMLInputElement).checked).toBe(false);
    expect(
      (within(dialog).getByRole('button', { name: 'Create draft' }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(((await messageRadio(dialog, /^ZZTEST/)) as HTMLInputElement).disabled).toBe(false);
  });

  it('WP-918 AC3 the message picker can be searched', async () => {
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('tr.zip', trZip()));
    const search = await within(dialog).findByRole('searchbox', { name: 'Search messages' }, WAIT);
    await user.type(search, 'test');
    const group = await messagePicker(dialog);
    expect(
      within(group)
        .getAllByRole('radio')
        .map((r) => r.getAttribute('value')),
    ).toEqual(['ZZTEST_D96A']);
    await user.clear(search);
    await user.type(search, 'nope');
    expect(within(dialog).getByText('No message matches the search.')).toBeTruthy();
  });

  it('WP-918 AC3b Q-1117 a directory without service files asks for them; added from the keyboard, it imports', async () => {
    const { own, other } = split(fixtureMembers('D01B'), '.01B');
    const { user, dialog } = await openImport();
    await user.upload(
      within(dialog).getByLabelText(FILES),
      zipFile('ed.zip', zip(nested(own, archiveOf))),
    );
    const prompt = await within(dialog).findByRole('region', { name: 'Files needed' }, WAIT);
    expect(prompt.textContent).toMatch(/syntax rules/);
    expect(prompt.textContent).toMatch(/service code list/);
    for (const archive of ['PART4_D.ZIP', 'UNSL.ZIP'])
      expect(prompt.textContent).toContain(archive);
    expect(prompt.textContent).toContain("D.01B: add D.96A's PART4_D.ZIP and UNSL.ZIP");

    const add = within(prompt).getByLabelText('Add files');
    await tabTo(user, add);
    await user.upload(add, zipFile('service.zip', zip(nested(other, archiveOf))));
    const radio = await messageRadio(dialog, /^ZZORDR/);
    await tabTo(user, radio);
    await user.keyboard(' ');
    expect((radio as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText(/Syntax rules come from service\.zip/)).toBeTruthy();
    await tabTo(user, within(dialog).getByRole('button', { name: 'Create draft' }));
    await user.keyboard('{Enter}');
    await within(dialog).findByText('Draft saved: edifact ZZORDR_D01B v1.', undefined, WAIT);
    expect(mutations()[0]?.variables.input).toMatchObject({ messageType: 'ZZORDR_D01B' });
  });

  it('WP-918 AC3b two releases give a choose step that works from the keyboard', async () => {
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), [
      zipFile('tr.zip', trZip()),
      zipFile('zz.zip', zip(nested(release99Z(), archiveOf))),
    ]);
    const choose = await within(dialog).findByRole('group', { name: /Choose the release/ }, WAIT);
    const radio = within(choose).getByRole('radio', { name: /D\.99Z/ });
    await tabTo(user, within(choose).getAllByRole('radio')[0] as HTMLElement);
    await user.keyboard('{ArrowDown}');
    expect((radio as HTMLInputElement).checked).toBe(true);
    await tabTo(user, within(dialog).getByRole('button', { name: 'Use this choice' }));
    await user.keyboard('{Enter}');
    expect(
      await within(dialog).findByText(/UN\/EDIFACT D\.99Z directory/, undefined, WAIT),
    ).toBeTruthy();
    expect((await messageRadio(dialog, /^ZZMINI/)).getAttribute('value')).toBe('ZZMINI_D99Z');
    // The other release's files are named as ignored.
    expect(within(dialog).getAllByText(/another release/).length).toBeGreaterThan(0);
  });

  it('WP-918 deliverable 2 Q-1138 a refusal, a checksum notice and an ignored program are shown', async () => {
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('x.zip', new Uint8Array(40)));
    expect((await within(dialog).findByRole('alert', {}, WAIT)).textContent).toMatch(
      /was not read: x.zip is not a zip archive/,
    );
    expect(
      (within(dialog).getByRole('button', { name: 'Create draft' }) as HTMLInputElement).disabled,
    ).toBe(true);

    const download = zip({ ...nested(fixtureMembers('D96A'), archiveOf), 'PKUNZIP.EXE': exe() });
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('d.zip', download));
    await messagePicker(dialog);
    // The invented texts differ from the published files: a notice, and the import goes on.
    expect(within(dialog).getByText(/differ from the published checksums/)).toBeTruthy();
    expect(within(dialog).getByText('d.zip > PKUNZIP.EXE: a program, not opened')).toBeTruthy();
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('WP-918 deliverable 4 a tenant grammar of the message type is named and can be opened instead', async () => {
    const existing = {
      id: '018f0000-0000-7000-8000-00000000e918',
      editype: 'edifact' as const,
      messageType: 'ZZMINI_D96A',
      version: 1,
      status: 'published' as const,
      shared: false,
      extendsId: null,
      title: null,
      description: null,
      body: { grammar: 1 },
      checksum: 'x',
    };
    api.world?.data[acme]?.grammars.push(existing as never);
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('tr.zip', trZip()));
    await user.click(await messageRadio(dialog, /^ZZMINI/));
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    const alert = await within(dialog).findByRole('alert', {}, WAIT);
    expect(alert.textContent).toMatch(/already has edifact ZZMINI_D96A v1 \(published\)/);
    await user.click(await button(alert, 'Open the existing grammar'));
    expect(push).toHaveBeenCalledWith(`/t/acme/config/grammars/${existing.id}`);
    expect(mutations()).toEqual([]);
  });

  it('WP-918 Q-1208 an archived tenant grammar of the message type does not block the import', async () => {
    api.world?.data[acme]?.grammars.push({
      id: '018f0000-0000-7000-8000-00000000e919',
      editype: 'edifact',
      messageType: 'ZZMINI_D96A',
      version: 1,
      status: 'published',
      shared: false,
      extendsId: null,
      title: null,
      description: null,
      body: { grammar: 1 },
      checksum: 'x',
      archivedAt: '2026-12-01T10:00:00.000Z',
    } as never);
    const { user, dialog } = await openImport();
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('tr.zip', trZip()));
    await user.click(await messageRadio(dialog, /^ZZMINI/));
    await user.click(within(dialog).getByRole('button', { name: 'Create draft' }));
    await within(dialog).findByText(/Draft saved: edifact ZZMINI_D96A v\d+\./, undefined, WAIT);
    expect(within(dialog).queryByRole('button', { name: 'Open the existing grammar' })).toBeNull();
    expect(mutations().map((m) => m.name)).toEqual(['SaveGrammarDraft']);
  });

  it('WP-918 AC4 REQ-WEB-007 axe finds no violation in the dialog states', async () => {
    const options = {
      runOnly: {
        type: 'tag' as const,
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
      },
      // happy-dom has no layout, so contrast is checked by the Playwright axe run in both themes.
      rules: { 'color-contrast': { enabled: false } },
    };
    const check = async (dialog: HTMLElement) => {
      const result = await axe.run(dialog, options);
      expect(
        result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`),
      ).toEqual([]);
    };
    const { own } = split(fixtureMembers('D01B'), '.01B');
    const { user, dialog } = await openImport();
    await check(dialog);
    await user.upload(
      within(dialog).getByLabelText(FILES),
      zipFile('ed.zip', zip(nested(own, archiveOf))),
    );
    await within(dialog).findByRole('region', { name: 'Files needed' }, WAIT);
    await check(dialog);
    await user.upload(within(dialog).getByLabelText(FILES), zipFile('tr.zip', trZip()));
    await messagePicker(dialog);
    await check(dialog);
  });

  for (const role of ['VIEWER', 'OPERATOR'] as const) {
    it(`WP-918 AC4 REQ-WEB-004 a ${role} sees neither the action nor the option`, async () => {
      render(
        <TenantProviders tenant="acme" role={role}>
          <GrammarList />
        </TenantProviders>,
      );
      await waitFor(() => expect(api.ops.map((o) => o.name)).toContain('GrammarList'), WAIT);
      expect(screen.queryByRole('button', { name: 'New grammar' })).toBeNull();
      expect(screen.queryByText(OPTION)).toBeNull();
    });
  }
});
