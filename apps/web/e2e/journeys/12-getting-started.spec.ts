import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { parse as parseYaml } from 'yaml';
import { continueWithEmail } from '../helpers.ts';
import {
  fieldsOf,
  GETTING_STARTED_STEPS,
  type GuidePage,
  parseGuidePage,
  rowsOf,
  substitute,
} from './getting-started-page.ts';
import { eventually, passPresignedRequests } from './stack-helpers.ts';

// WP-904: the tutorial docs/guide/getting-started.md, performed on the local stack. The journey
// reads the page's step tables and file blocks and does each step in the console with those
// values, using each table's field names as the console labels to fill. Changing a value or a
// field name on the page without the console agreeing fails it. It times the steps from the
// first sign-in to the delivered file and fails over 15 minutes (P9 backlog entry 1).
// Tagged e2e-stack and getting-started. It creates fixed codes, so it needs a fresh database: the
// isolated stack `pnpm test:e2e:stack` starts has one.

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const PAGE: GuidePage = parseGuidePage(
  readFileSync(join(REPO, 'docs/guide/getting-started.md'), 'utf8'),
);
const DEMO_DIR = process.env.E2E_DEMO_DIR ?? '';
const VARS = { demo: DEMO_DIR };
/** The tutorial's promise: from signing in to the delivered file in under 15 minutes. */
const LIMIT_MS = 15 * 60_000;
/** A page that `next dev` may compile on its first visit (Monaco, detail pages). */
const PAGE_TIMEOUT = 60_000;
/** How long a run may take on a busy machine. */
const RUN_TIMEOUT = 150_000;

// One test, so that the clock covers every step; more than the limit, so that a slow run fails on
// the limit with its time printed rather than on the test timeout.
test.describe.configure({ timeout: LIMIT_MS + 10 * 60_000 });

/** The page's file block `name`. */
function fileOf(name: string): string {
  const text = PAGE.files.get(name);
  if (text === undefined) throw new Error(`the page has no file block ${name}`);
  return text;
}

/**
 * The rows of one `Field | Value` table of a step. `take` reads a field by name; `rest` reads the
 * fields not taken yet; `done` checks that every row of the table was used.
 */
function tableOf(id: string, index = 0) {
  const rows = fieldsOf(PAGE, id, index);
  const used = new Set<number>();
  return {
    take(field: string): string {
      const at = rows.findIndex((r, n) => r.field === field && !used.has(n));
      if (at === -1) throw new Error(`${id} table ${index + 1} has no field ${field}`);
      used.add(at);
      return substitute(rows[at]?.value ?? '', VARS);
    },
    rest(): { field: string; value: string }[] {
      const left = rows.flatMap((r, n) => (used.has(n) ? [] : [{ n, ...r }]));
      for (const { n } of left) used.add(n);
      return left.map(({ field, value }) => ({ field, value: substitute(value, VARS) }));
    },
    done() {
      const left = rows.filter((_, n) => !used.has(n)).map((r) => r.field);
      expect(left, `${id} table ${index + 1}: fields the journey did not use`).toEqual([]);
    },
  };
}

/** The screen a step names. */
function screenOf(id: string): string {
  const screen = PAGE.steps.get(id)?.screen;
  if (screen === undefined) throw new Error(`${id} names no screen`);
  return screen;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The control a field name labels inside `scope`: its exact label, the label with the required
 * marker, or a select wrapped in its label (whose name then includes the chosen option).
 */
async function controlFor(scope: Locator, field: string): Promise<Locator> {
  // A wrapped select's label text runs straight on into its options ("EditypeEDIFACT…").
  const candidates = [
    scope.getByLabel(field, { exact: true }),
    scope.getByLabel(new RegExp(`^${escapeRe(field)} \\*$`)),
    scope.getByLabel(new RegExp(`^${escapeRe(field)}`)).and(scope.locator('select')),
    scope
      .locator('label')
      .filter({ hasText: new RegExp(`^\\s*${escapeRe(field)}`) })
      .locator('select'),
  ];
  const [a, b, c, d] = candidates as [Locator, Locator, Locator, Locator];
  await expect(a.or(b).or(c).or(d), `the console has a field labelled ${field}`).not.toHaveCount(0);
  for (const control of candidates) {
    if ((await control.count()) === 0) continue;
    await expect(control, `the console has one field labelled ${field}`).toHaveCount(1);
    return control;
  }
  throw new Error(`no field labelled ${field}`);
}

/** Sets one field from the page: a radio of a group, a select, a file input or a text field. */
async function setField(scope: Locator, field: string, value: string) {
  const group = scope.getByRole('group', { name: field, exact: true });
  if ((await group.getByRole('radio').count()) > 0) {
    await group.getByLabel(value, { exact: true }).check();
    return;
  }
  const control = await controlFor(scope, field);
  const kind = await control.evaluate((el) =>
    el instanceof HTMLSelectElement
      ? 'select'
      : el instanceof HTMLInputElement && el.type === 'file'
        ? 'file'
        : 'text',
  );
  if (kind === 'select') {
    await control.selectOption(value);
  } else if (kind === 'file') {
    const mimeType = value.endsWith('.json') ? 'application/json' : 'text/plain';
    await control.setInputFiles({ name: value, mimeType, buffer: Buffer.from(fileOf(value)) });
  } else {
    // A value naming a file block means the block's text, pasted into the field.
    await control.fill(PAGE.files.has(value) ? fileOf(value).trimEnd() : value);
  }
}

/** Sets every remaining field of a table, in page order. */
async function fillAll(scope: Locator, table: ReturnType<typeof tableOf>) {
  for (const { field, value } of table.rest()) await setField(scope, field, value);
  table.done();
}

/** The open dialog (a Next.js dev overlay may be a second `dialog`). */
const dialogOf = (page: Page) => page.locator('[role=dialog][data-state=open]');

async function save(page: Page) {
  const dialog = dialogOf(page);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** A config item's detail page. */
const DETAIL = (kind: string) => new RegExp(`/t/acme/config/${kind}/[0-9a-f-]{36}$`);

/**
 * Replaces everything in a Monaco editor with `text`, as a paste does: the editor keeps the
 * text's own indentation, where typing would add its own.
 */
async function pasteInto(page: Page, editor: Locator, text: string) {
  await editor.waitFor({ timeout: PAGE_TIMEOUT });
  await editor.locator('.view-lines').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await editor
    .locator('textarea')
    .first()
    .evaluate((el, value) => {
      const data = new DataTransfer();
      data.setData('text/plain', value);
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, text);
}

/** Starts the route on Runs and returns how the run ended. */
async function runRoute(page: Page, route: string) {
  await page.getByLabel('Route', { exact: true }).selectOption({ label: route });
  await page.getByRole('button', { name: 'Run route now' }).click();
  const final = /^Run (\S+) ended (\w+): \d+ pending, (\d+) ok, (\d+) error$/;
  const ended = page.getByText(final);
  const stopped = page.getByText(/^Run \S+ is still running after \d+ checks/);
  try {
    await expect(ended.or(stopped)).toBeVisible({ timeout: RUN_TIMEOUT });
    if (await ended.isVisible()) return final.exec((await ended.textContent()) ?? '')?.[2] ?? '';
  } catch {
    // Neither line in time: the Runs list has the last word.
  }
  // Columns: Started, Trigger, Route, Status, Pending, OK, Error, Duration.
  const code = route.split(' · ')[0] ?? route;
  const status = page.getByRole('row').filter({ hasText: code }).first().getByRole('cell').nth(3);
  await eventually(
    page,
    screenOf('step-run'),
    async () => {
      await expect(status).not.toHaveText('RUNNING', { timeout: 5_000 });
    },
    RUN_TIMEOUT,
  );
  return ((await status.textContent()) ?? '').trim();
}

test.beforeAll(async () => {
  expect(DEMO_DIR, 'E2E_DEMO_DIR names the demo folder').not.toBe('');
  expect([...PAGE.steps.keys()]).toEqual([...GETTING_STARTED_STEPS]);
  // "Start the stack": the reader creates the two folders the channels name.
  for (const id of ['step-channel-in', 'step-channel-out'])
    await mkdir(tableOf(id).take('Folder'), { recursive: true });
});

test.afterAll(async () => {
  for (const id of ['step-channel-in', 'step-channel-out'])
    await rm(tableOf(id).take('Folder'), { recursive: true, force: true });
});

test('WP-904 AC1 AC2 @e2e-stack @getting-started: the tutorial, step by step, in under 15 minutes', async ({
  page,
}) => {
  const started = performance.now();

  await test.step('step-sign-in', async () => {
    const t = tableOf('step-sign-in');
    await page.goto(screenOf('step-sign-in'));
    await continueWithEmail(page, t.take('Work email'));
    await page.locator('input[name="username"]').fill(t.take('Username'));
    await page.locator('textarea[name="claims"]').fill(fileOf(t.take('Claims')).trim());
    await page.locator('input[type="submit"], button[type="submit"]').first().click();
    const want = screenOf('step-sign-in').replace(/\/$/, '');
    await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === want);
    t.done();
  });

  await test.step('step-partner', async () => {
    const t = tableOf('step-partner');
    const [code, name] = [t.take('Code'), t.take('Name')];
    await page.goto(screenOf('step-partner'));
    await page.getByRole('button', { name: 'New partner' }).click();
    await setField(dialogOf(page), 'Code', code);
    await setField(dialogOf(page), 'Name', name);
    await fillAll(dialogOf(page), t);
    await save(page);
    await expect(page.getByRole('row').filter({ hasText: code })).toContainText(name);
  });

  for (const id of ['step-channel-in', 'step-channel-out']) {
    await test.step(id, async () => {
      const t = tableOf(id);
      const code = fieldsOf(PAGE, id).find((f) => f.field === 'Code')?.value ?? '';
      await page.goto(screenOf(id));
      await page.getByRole('button', { name: 'New channel' }).click();
      await fillAll(dialogOf(page), t);
      await save(page);
      await expect(page.getByRole('row').filter({ hasText: code })).toContainText('localdir');
    });
  }

  await test.step('step-grammar', async () => {
    const t = tableOf('step-grammar');
    const yaml = await readFile(join(REPO, t.take('YAML')), 'utf8');
    const { title } = parseYaml(yaml) as { title: string };
    const editype = fieldsOf(PAGE, 'step-grammar').find((f) => f.field === 'Editype')?.value;
    const type = fieldsOf(PAGE, 'step-grammar').find((f) => f.field === 'Message type')?.value;
    await page.goto(screenOf('step-grammar'));
    await page.getByRole('button', { name: 'New grammar' }).click();
    const dialog = page.getByRole('dialog', { name: 'New grammar' });
    await fillAll(dialog, t);
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(page).toHaveURL(DETAIL('grammars'), { timeout: PAGE_TIMEOUT });
    await pasteInto(page, page.getByTestId('grammar-yaml').locator('.monaco-editor'), yaml);
    // The pasted sample shows in the tree preview: its order group and records.
    const tree = page.locator('section[aria-labelledby="grammar-tree-h"]');
    await expect(tree).toContainText('ORDER');
    await expect(tree).toContainText('LIN');
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText('Draft saved.')).toBeVisible();
    // The saved draft is the sample: once reloaded, its title names the grammar.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(title, {
      timeout: PAGE_TIMEOUT,
    });
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Publish version 1' }).click();
    await expect(
      page.getByText(`${editype?.toLowerCase()} · ${type} v1 · published`),
    ).toBeVisible();
  });

  await test.step('step-mapping', async () => {
    const t = tableOf('step-mapping');
    const source = fileOf(t.take('Code editor'));
    await page.goto(screenOf('step-mapping'));
    await page.getByRole('button', { name: 'New mapping' }).click();
    const dialog = page.getByRole('dialog', { name: 'New mapping' });
    await fillAll(dialog, t);
    await dialog.getByRole('button', { name: 'Create draft' }).click();
    await expect(page).toHaveURL(DETAIL('mappings'), { timeout: PAGE_TIMEOUT });
    await pasteInto(page, page.locator('.monaco-editor').first(), source);
  });

  await test.step('step-test-case', async () => {
    await passPresignedRequests(page);
    const code = fieldsOf(PAGE, 'step-mapping').find((f) => f.field === 'Code')?.value ?? '';
    await page.getByRole('button', { name: 'Add test case' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add test case' });
    await fillAll(dialog, tableOf('step-test-case'));
    await dialog.getByRole('button', { name: 'Save test case' }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByText(new RegExp(`^${escapeRe(code)} · `))).toContainText(/draft v\d+/);
    await expect(page.getByText('Tests ran: 1 passed, 0 failed.')).toBeVisible();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    const publish = page.getByRole('dialog', { name: /^Publish .+ v\d+\?$/ });
    await expect(publish.getByText('All 1 test cases pass.')).toBeVisible();
    await fillAll(publish, tableOf('step-test-case', 1));
    await publish.getByRole('button', { name: 'Publish version 1' }).click();
    await expect(page.getByText('Published version 1.')).toBeVisible();
  });

  await test.step('step-rule', async () => {
    const rows = fieldsOf(PAGE, 'step-rule');
    const value = (f: string) => rows.find((r) => r.field === f)?.value ?? '';
    await page.goto(screenOf('step-rule'));
    await page.getByRole('button', { name: 'New rule' }).click();
    await fillAll(dialogOf(page), tableOf('step-rule'));
    await save(page);
    await expect(
      page.getByRole('row').filter({ hasText: value('From message type') }),
    ).toContainText(value('Mapping'));
  });

  await test.step('step-route', async () => {
    const code = fieldsOf(PAGE, 'step-route').find((f) => f.field === 'Code')?.value ?? '';
    await page.goto(screenOf('step-route'));
    await page.getByRole('button', { name: 'New route' }).click();
    const dialog = dialogOf(page);
    await fillAll(dialog, tableOf('step-route', 0));
    await dialog.getByRole('button', { name: 'Add inbound legs' }).click();
    await fillAll(dialog.getByRole('group', { name: 'Inbound legs 1' }), tableOf('step-route', 1));
    await dialog.getByRole('button', { name: 'Add outbound legs' }).click();
    await fillAll(dialog.getByRole('group', { name: 'Outbound legs 1' }), tableOf('step-route', 2));
    await save(page);
    await expect(page.getByRole('row').filter({ hasText: code })).toBeVisible();
  });

  await test.step('step-run', async () => {
    const drop = tableOf('step-run', 0);
    const name = drop.take('File');
    const folder = drop.take('Folder');
    drop.done();
    // Written beside the folder first, so no poll reads half a file.
    const part = join(folder, '..', `.${name}.part`);
    await writeFile(part, fileOf(name));
    await rename(part, join(folder, name));
    const run = tableOf('step-run', 1);
    await page.goto(screenOf('step-run'));
    expect(await runRoute(page, run.take('Route'))).toBe('OK');
    run.done();
  });

  await test.step('step-follow', async () => {
    for (const row of rowsOf(PAGE, 'step-follow')) {
      const [screen = ''] = row.Screen ?? [];
      const find = row['Find the row with'] ?? [];
      const shows = row['It shows'] ?? [];
      const path = `/t/acme/${screen.toLowerCase()}`;
      let match = page.getByRole('row');
      for (const text of find) match = match.filter({ hasText: text });
      // The worker and the search index catch up in the background.
      await eventually(page, path, async () => {
        await expect(match).toHaveCount(1, { timeout: 5_000 });
      });
      for (const text of shows) await expect(match).toContainText(text);
    }
    // The trace, opened from the file's row on Outbound.
    const file = fieldsOf(PAGE, 'step-delivered').find((f) => f.field === 'File')?.value ?? '';
    const received = fieldsOf(PAGE, 'step-run').find((f) => f.field === 'File')?.value ?? '';
    await page.goto(screenOf('step-follow'));
    await page.getByRole('link', { name: `Open trace for ${file}`, exact: true }).click();
    await expect(page).toHaveURL(/\/t\/acme\/trace\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
    const main = page.getByRole('main');
    await expect(main).toContainText(received, { timeout: PAGE_TIMEOUT });
    await expect(main).toContainText(file);
  });

  await test.step('step-delivered', async () => {
    const t = tableOf('step-delivered');
    const path = join(t.take('Folder'), t.take('File'));
    const expected = JSON.parse(fileOf(t.take('Content'))) as unknown;
    t.done();
    await expect
      .poll(async () => readFile(path, 'utf8').then(JSON.parse, () => undefined), {
        timeout: RUN_TIMEOUT,
      })
      .toEqual(expected);
  });

  const elapsed = performance.now() - started;
  const minutes = Math.floor(elapsed / 60_000);
  const seconds = Math.round((elapsed % 60_000) / 1000);
  const line = `getting-started: sign-in to delivered file took ${minutes} min ${seconds} s of scripted time`;
  console.log(line);
  test.info().annotations.push({ type: 'scripted time', description: line });
  expect(elapsed, line).toBeLessThan(LIMIT_MS);
});
