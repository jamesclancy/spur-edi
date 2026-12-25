// WP-510 grammar screens. The list runs against the WP-008 mock API as it is; the editor specs
// answer grammar operations in the browser (page.route) with the packages/grammar-packs overlay
// fixtures, since the mock API's grammar bodies are placeholders and its parseSample has no issues.
// WP-516 adds publish and the reference page on the same fixtures.
import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import {
  globexOverlay,
  OVERLAY_ID,
  overlayGrammar,
  PACK_ID,
  PUBLISHED_ID,
  packGrammar,
  publishedGrammar,
} from '../test/fixtures/grammars.ts';
import {
  axeBlocking,
  expectNameContainsText,
  labelInNameViolations,
  signIn,
  watchCspViolations,
} from './helpers.ts';

interface Seen {
  operations: { operationName: string; variables: Record<string, unknown> }[];
  uploads: { method: string; body: string; contentType: string | undefined }[];
}

const BY_ID: Record<string, unknown> = {
  [PACK_ID]: packGrammar,
  [OVERLAY_ID]: overlayGrammar,
  [PUBLISHED_ID]: publishedGrammar,
};

const ISSUE = {
  code: 'FIELD_INVALID',
  severity: 'ERROR',
  message: 'Quantity is not a number',
  recordId: 'QTY',
  path: 'SG25[3]/QTY[1]',
  fieldAddr: 'C186.6060',
  line: 14,
  byteOffset: 412,
};

async function mockGrammarApi(
  page: Page,
  saveErrors: { field: string[] | null; code: string; message: string }[] = [],
): Promise<Seen> {
  const seen: Seen = { operations: [], uploads: [] };
  await page.route('**/__e2e_upload/**', async (route) => {
    const request = route.request();
    seen.uploads.push({
      method: request.method(),
      body: request.postData() ?? '',
      contentType: request.headers()['content-type'],
    });
    await route.fulfill({ status: 200, body: '' });
  });
  await page.route('**/api/graphql', async (route) => {
    const body = route.request().postDataJSON() as {
      operationName: string;
      variables: Record<string, unknown>;
    };
    const data = ((): unknown => {
      switch (body.operationName) {
        case 'GrammarEditor':
          return { grammar: BY_ID[String(body.variables.id)] ?? null };
        case 'SaveGrammarDraft':
          return {
            saveGrammarDraft: {
              grammar: saveErrors.length ? null : { id: OVERLAY_ID, version: 2, status: 'DRAFT' },
              errors: saveErrors,
            },
          };
        case 'CreateSampleUpload':
          return {
            createUpload: {
              uploadKey: 't/acme/uploads/sample/e2e-1',
              url: new URL('/__e2e_upload/e2e-1?sig=x', page.url()).toString(),
              headers: { 'content-type': 'application/octet-stream' },
            },
          };
        case 'PublishGrammar':
          return {
            publishGrammar: {
              grammar: { id: String(body.variables.id), version: 2, status: 'PUBLISHED' },
              errors: [],
            },
          };
        case 'ParseSample':
          return {
            parseSample: { ok: false, documents: 1, tree: { rec: 'UNH' }, issues: [ISSUE] },
          };
        default:
          return undefined;
      }
    })();
    if (data === undefined) return route.continue();
    seen.operations.push(body);
    return route.fulfill({ json: { data } });
  });
  return seen;
}

const editorPath = (id: string, tenant = 'acme') => `/t/${tenant}/config/grammars/${id}`;

async function openEditor(page: Page, id: string, tenant = 'acme') {
  await page.goto(editorPath(id, tenant));
  await page.locator('.monaco-editor').first().waitFor();
}

const markers = async (page: Page) =>
  JSON.parse((await page.getByTestId('grammar-yaml').getAttribute('data-markers')) ?? '[]') as {
    startLine: number;
    path: string;
    message: string;
  }[];

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test('REQ-GRM-001 the list shows shared packs and tenant grammars, filtered by search', async ({
  page,
}) => {
  await page.goto('/t/acme/config/grammars');
  const table = page.getByRole('table', { name: 'Grammars' });
  await expect(table.getByRole('row', { name: /ORDERS D\.96A.*Shared pack/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /Globex ORDERS.*Tenant/ })).toBeVisible();
  await page.getByLabel('Search').fill('globex');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page).toHaveURL(/search=globex/);
  await expect(table.getByRole('row', { name: /Globex ORDERS/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /ORDERS D\.96A/ })).toHaveCount(0);
});

test('REQ-GRM-001 invalid YAML shows a marker with the schema path; fixing it clears it; completion offers schema keys', async ({
  page,
}) => {
  await mockGrammarApi(page);
  await openEditor(page, OVERLAY_ID);
  await expect(page.getByText('No schema problems.')).toBeVisible();
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('colour: blue');
  await expect.poll(async () => (await markers(page)).map((m) => m.path)).toEqual(['/colour']);
  const [marker] = await markers(page);
  const lines = await page.locator('.monaco-editor .view-line').count();
  expect(marker?.startLine).toBeGreaterThan(1);
  expect(lines).toBeGreaterThan(0);
  await expect(page.locator('.monaco-editor .squiggly-error').first()).toBeAttached();
  await expect(
    page.getByText(/line \d+ \/colour: must NOT have additional properties/),
  ).toBeVisible();
  // Fix: remove the line again.
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Delete');
  await expect(page.getByText('No schema problems.')).toBeVisible();
  // Completion from grammar.v1.json at a top-level key position.
  await page.keyboard.type('exa');
  await page.keyboard.press('Control+Space');
  await expect(page.locator('.suggest-widget').getByText('example')).toBeVisible();
});

test('Q-481 REQ-GRM-001 the grammar editor validates as the user types under a CSP without eval, with no violation', async ({
  page,
}) => {
  const violations = await watchCspViolations(page);
  await mockGrammarApi(page);
  const res = await page.goto(editorPath(OVERLAY_ID));
  expect(res?.headers()['content-security-policy']).not.toContain("'unsafe-eval'");
  await page.locator('.monaco-editor').first().waitFor();
  await expect(page.getByText('No schema problems.')).toBeVisible();
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('Control+End');
  // The precompiled validator (packages/grammar) reports the unknown key as it is typed.
  await page.keyboard.type('colour: blue');
  await expect(
    page.getByText(/line \d+ \/colour: must NOT have additional properties/),
  ).toBeVisible();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Delete');
  await expect(page.getByText('No schema problems.')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(violations).toEqual([]);
});

test('REQ-API-004 save sends the parsed body, and a UserError body path becomes a marker on its node', async ({
  page,
}) => {
  const seen = await mockGrammarApi(page, [
    {
      field: ['input', 'body', 'records', 'NAD', 'fields', '0', 'max'],
      code: 'CONFIG_INVALID',
      message: 'Too long for Globex',
    },
  ]);
  await openEditor(page, OVERLAY_ID);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'The draft was not saved' }),
  ).toContainText('Too long for Globex');
  const save = seen.operations.find((o) => o.operationName === 'SaveGrammarDraft');
  expect(save?.variables.input).toEqual({
    id: OVERLAY_ID,
    editype: 'EDIFACT',
    messageType: 'ORDERS_GLOBEX',
    extendsId: PACK_ID,
    body: globexOverlay,
  });
  const server = (await markers(page)).find((m) => m.path === '/records/NAD/fields/0/max');
  expect(server?.message).toContain('CONFIG_INVALID: Too long for Globex');
  expect(server?.startLine).toBeGreaterThan(1);
});

test('REQ-GRM-017 the tree preview shows the merged structure and each note’s layer, with descriptions sanitised', async ({
  page,
}) => {
  await mockGrammarApi(page);
  await openEditor(page, OVERLAY_ID);
  const tree = page.getByRole('tree', { name: 'Grammar structure' });
  await tree.getByRole('treeitem', { name: /^UNS/ }).click();
  const uns = page.getByRole('region', { name: /^Details of UNS/ });
  await expect(uns.getByText('description, notes · Overlay ORDERS_GLOBEX v2')).toBeVisible();
  // The record's own badge comes first; its field 0081 has one of the same text.
  await expect(
    uns.getByText('title, usage, example · Base pack ORDERS_D96A v1').first(),
  ).toBeVisible();
  await expect(uns).toContainText('<script>');
  const sg2 = tree.getByRole('treeitem', { name: /^SG2 Parties/ });
  await sg2.click();
  await expect(tree.getByRole('treeitem', { level: 2 })).toHaveCount(1);
  expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
  const hrefs = await page
    .locator('main a[href]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''));
  for (const href of hrefs) expect(href).not.toMatch(/^\s*javascript:/i);
});

test('REQ-GRM-004 parse sample uploads to the presigned URL, lists every issue field, and selecting one highlights its node', async ({
  page,
}) => {
  const seen = await mockGrammarApi(page);
  await openEditor(page, OVERLAY_ID);
  await page.getByLabel('Sample file').setInputFiles({
    name: 'orders.edi',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from("UNH+1+ORDERS:D:96A:UN'"),
  });
  await page.getByRole('button', { name: 'Upload and parse' }).click();
  await expect(page.getByText(/Parsed with errors: 1 document, 1 issue/)).toBeVisible();
  expect(seen.uploads).toEqual([
    { method: 'PUT', body: "UNH+1+ORDERS:D:96A:UN'", contentType: 'application/octet-stream' },
  ]);
  const parse = seen.operations.find((o) => o.operationName === 'ParseSample');
  expect(parse?.variables).toEqual({
    grammarId: OVERLAY_ID,
    uploadKey: 't/acme/uploads/sample/e2e-1',
  });
  const row = page.getByRole('table', { name: 'Parse issues' }).getByRole('row').nth(1);
  for (const cell of [
    'FIELD_INVALID',
    'error',
    'Quantity is not a number',
    'QTY',
    'SG25[3]/QTY[1]',
    'C186.6060',
    '14',
    '412',
  ]) {
    await expect(row.getByRole('cell', { name: cell, exact: true })).toBeVisible();
  }
  await row.getByRole('button', { name: 'Show in tree' }).click();
  await expect(page.getByRole('treeitem', { name: /^QTY/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});

test('REQ-WEB-004 shared packs and published versions open read-only; viewers see no edit controls', async ({
  page,
}) => {
  await mockGrammarApi(page);
  await openEditor(page, PACK_ID);
  await expect(page.getByText('Shared pack: read-only.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save draft' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Publish' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Extend' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: /\(read-only\)/ })).toBeAttached();

  await openEditor(page, PUBLISHED_ID);
  await expect(page.getByText('Published version: read-only.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save draft' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Publish' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New draft' })).toBeVisible();

  // The mock API makes the signed-in user a Viewer in globex.
  await openEditor(page, OVERLAY_ID, 'globex');
  await expect(page.getByText('Your role can view this grammar but not edit it.')).toBeVisible();
  for (const name of ['Save draft', 'New draft', 'Extend', 'Upload and parse', 'Publish']) {
    await expect(page.getByRole('button', { name })).toHaveCount(0);
  }
  await expect(page.getByRole('textbox', { name: /\(read-only\)/ })).toBeAttached();
  await openEditor(page, PACK_ID, 'globex');
  await expect(page.getByRole('button', { name: 'Extend' })).toHaveCount(0);
});

test('REQ-WEB-007 the grammar tree is navigable by keyboard', async ({ page }) => {
  await mockGrammarApi(page);
  await openEditor(page, OVERLAY_ID);
  const tree = page.getByRole('tree', { name: 'Grammar structure' });
  await tree.getByRole('treeitem', { name: /^UNH/ }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(tree.getByRole('treeitem', { name: /^BGM/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const sg2 = tree.getByRole('treeitem', { name: /^SG2 Parties/ });
  await expect(sg2).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(sg2).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(tree.getByRole('treeitem', { name: /^NAD/ })).toBeFocused();
  await page.keyboard.press('End');
  await expect(tree.getByRole('treeitem', { name: /^UNT/ })).toBeFocused();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 grammar list, editor and tree pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mockGrammarApi(page);
    const check = (label: string) => axeBlocking(page, label);
    await page.goto('/t/acme/config/grammars');
    await page.getByRole('table', { name: 'Grammars' }).getByRole('link').first().waitFor();
    await check('list');
    await openEditor(page, OVERLAY_ID);
    await page.getByRole('treeitem', { name: /^SG25/ }).click();
    await page.waitForLoadState('networkidle');
    await check('editor and tree');
    await openEditor(page, PACK_ID);
    await check('shared pack');
  });
}

test('REQ-WEB-004 publish asks for confirmation, calls publishGrammar, and the version opens read-only', async ({
  page,
}) => {
  const seen = await mockGrammarApi(page);
  await openEditor(page, OVERLAY_ID);
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish ORDERS_GLOBEX v2?' });
  await expect(dialog).toBeVisible();
  expect(seen.operations.some((o) => o.operationName === 'PublishGrammar')).toBe(false);
  await dialog.getByRole('button', { name: 'Publish version 2' }).click();
  await expect(page.getByText('Published version: read-only.')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(
    seen.operations.filter((o) => o.operationName === 'PublishGrammar').map((o) => o.variables),
  ).toEqual([{ id: OVERLAY_ID }]);
  for (const name of ['Publish', 'Save draft']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'New draft' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: /\(read-only\)/ })).toBeAttached();
});

test('REQ-GRM-019 the reference page lists the merged structure with layers and downloads one self-contained file', async ({
  page,
  context,
}) => {
  await mockGrammarApi(page);
  await openEditor(page, OVERLAY_ID);
  await page.getByRole('link', { name: 'Reference page' }).click();
  await expect(page).toHaveURL(new RegExp(`/config/grammars/${OVERLAY_ID}/reference$`));
  const ref = page.getByTestId('grammar-reference');
  await expect(ref.getByRole('heading', { level: 1, name: 'Globex purchase order' })).toBeVisible();
  const top = await ref.locator('article > section > h2 code').allTextContents();
  expect(top).toEqual(['UNH', 'BGM', 'DTM', 'SG2', 'SG25', 'UNS', 'UNT']);
  const nad = ref.locator('section[data-key="structure:SG2/NAD"]');
  await expect(nad.getByRole('heading', { name: 'NAD Party (Globex)' })).toBeVisible();
  await expect(nad.getByRole('table', { name: 'Fields of NAD' })).toContainText('edifact_3035');
  const uns = ref.locator('section[data-key="structure:UNS"]');
  await expect(uns.getByText('description, notes · Overlay ORDERS_GLOBEX v2')).toBeVisible();
  await expect(uns).toContainText('<script>');
  expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
  const hrefs = await ref
    .locator('a[href]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''));
  for (const href of hrefs) expect(href).toMatch(/^(https?:|mailto:)/);
  // Print hides the console around the reference.
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('button', { name: 'Download' })).toBeHidden();
  await expect(ref.locator('h1')).toBeVisible();
  await page.emulateMedia({ media: 'screen' });

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('ORDERS_GLOBEX-v2-reference.html');
  const file = await readFile((await download.path()) as string, 'utf8');
  expect(file).not.toMatch(/<script|<link|<img|<iframe|\ssrc=|@import|url\(/i);
  // Opened on its own, the file makes no requests and shows the same content.
  const offline = await context.newPage();
  const requests: string[] = [];
  offline.on('request', (r) => requests.push(r.url()));
  await offline.setContent(file);
  expect(await offline.locator('article > section > h2 code').allTextContents()).toEqual(top);
  expect(await offline.locator('article').textContent()).toBe(
    await ref.locator('article').textContent(),
  );
  expect(requests).toEqual([]);
  await offline.close();
});

test('REQ-GRM-019 shared packs and viewers can open the reference page', async ({ page }) => {
  await mockGrammarApi(page);
  await page.goto(`${editorPath(PACK_ID)}/reference`);
  await expect(page.getByTestId('grammar-reference').getByRole('heading', { level: 1 })).toHaveText(
    'Purchase order (UN/EDIFACT ORDERS, D.96A)',
  );
  await page.goto(`${editorPath(OVERLAY_ID, 'globex')}/reference`);
  await expect(page.getByRole('button', { name: 'Download' })).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 the reference page and publish dialog pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    // Two axe runs; CI is several times slower than a workstation.
    test.slow();
    await page.emulateMedia({ colorScheme: scheme });
    await mockGrammarApi(page);
    await page.goto(`${editorPath(OVERLAY_ID)}/reference`);
    await page.getByTestId('grammar-reference').locator('h1').waitFor();
    await page.waitForLoadState('networkidle');
    await axeBlocking(page, 'reference page');
    await openEditor(page, OVERLAY_ID);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('dialog').waitFor();
    await axeBlocking(page, 'publish dialog');
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 SC 2.5.3 each grammar tree item's name contains its visible text and starts with its segment id in the ${scheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mockGrammarApi(page);
    await openEditor(page, OVERLAY_ID);
    const tree = page.getByRole('tree', { name: 'Grammar structure' });
    // Two levels: both groups open, by keyboard, and an item of the second level selected.
    await tree.getByRole('treeitem', { name: /^SG2 Parties/ }).focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(tree.getByRole('treeitem', { name: /^NAD/ })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    const sg25 = tree.getByRole('treeitem', { name: /^SG25/ });
    await expect(sg25).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(sg25).toHaveAttribute('aria-expanded', 'true');
    await expect(sg25).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press(' ');
    const lin = tree.getByRole('treeitem', { name: /^LIN/ });
    await expect(lin).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('region', { name: /^Details of LIN/ })).toBeVisible();
    await expect(tree.getByRole('treeitem', { level: 2 })).toHaveCount(3);
    const ids = ['UNH', 'BGM', 'DTM', 'SG2', 'NAD', 'SG25', 'LIN', 'QTY', 'UNS', 'UNT'];
    const items = tree.getByRole('treeitem');
    await expect(items).toHaveCount(ids.length);
    for (const [i, id] of ids.entries()) {
      await expect(items.nth(i)).toHaveAccessibleName(new RegExp(`^${id}\\b`));
      await expectNameContainsText(items.nth(i));
    }
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(items.last()).toBeFocused();
    expect(await labelInNameViolations(page, 'grammar tree')).toEqual([]);
  });
}
