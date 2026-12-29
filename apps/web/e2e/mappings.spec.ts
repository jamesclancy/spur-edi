// WP-511 mapping studio against the WP-008 mock API with the CR-027 test bench mapping (WP-525):
// its test run has one passing, one failing and one error case. The mock's grammar bodies are
// placeholders, so the specs answer MappingGrammars with the packages/grammar-packs ORDERS D.96A
// and JSON order samples, and point the mapping at ORDERS_D96A with the section 10 example as its
// draft. Everything else reaches the mock API. Role-specific behaviour is in the component tests,
// since the mock API runs every request as an admin.
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  MOCK_TEST_FILE_KEYS,
  MOCK_TEST_FILES,
} from '../../../packages/graphql/src/mocks/mapping-tests.ts';
import { jsonOrderGrammar, packGrammar, SECTION_10_MAPPING } from '../test/fixtures/grammars.ts';
import {
  axeBlocking,
  expectNameContainsText,
  labelInNameViolations,
  signIn,
  watchCspViolations,
} from './helpers.ts';

/** MOCK_TEST_IDS.mapping in packages/graphql/src/mocks/mapping-tests.ts. */
const MAPPING_ID = 'f1000000-0000-4000-8000-000000000002';
const studioPath = `/t/acme/config/mappings/${MAPPING_ID}`;
/** FIXTURE_IDS.mapping[0]: ORDERS-850, published v1 and draft v2. */
const HISTORY_ID = 'f1000000-0000-4000-8000-000000000001';
const historyPath = `/t/acme/config/mappings/${HISTORY_ID}`;
const RUN = Date.now().toString(36);

/** A section 9 tree of the seeded ORDERS input: the mock's parseSample returns a placeholder. */
const INPUT_TREE = {
  rec: 'UNH',
  f: { '0062': '1' },
  c: [
    { rec: 'BGM', f: { '1004': 'PO-1001' } },
    { rec: 'SG25', f: {}, c: [{ rec: 'LIN', f: { '1082': '1' } }] },
  ],
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, PUT',
  'access-control-allow-headers': '*',
};

/**
 * The mock API's presigned URLs point at payloads.mock.invalid, which nothing serves: GETs are
 * answered from MOCK_TEST_FILES (WP-525), PUTs are recorded.
 */
async function servePayloads(page: Page): Promise<{ method: string; key: string; body: string }[]> {
  const seen: { method: string; key: string; body: string }[] = [];
  await page.route('https://payloads.mock.invalid/**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const key = decodeURIComponent(new URL(request.url()).pathname.slice(1));
    seen.push({ method: request.method(), key, body: request.postData() ?? '' });
    if (request.method() === 'PUT') return route.fulfill({ status: 200, headers: CORS, body: '' });
    const text = MOCK_TEST_FILES[key];
    return text === undefined
      ? route.fulfill({ status: 404, headers: CORS, body: '' })
      : route.fulfill({ status: 200, headers: CORS, body: text });
  });
  return seen;
}

interface Op {
  operationName: string;
  variables: Record<string, unknown>;
}

async function mockStudio(
  page: Page,
  opts: { source?: string; saveErrors?: unknown[] } = {},
): Promise<Op[]> {
  const seen: Op[] = [];
  await page.route('**/api/graphql', async (route) => {
    const body = route.request().postDataJSON() as Op;
    seen.push(body);
    if (body.operationName === 'MappingGrammars') {
      return route.fulfill({ json: { data: { from: [packGrammar], to: [jsonOrderGrammar] } } });
    }
    if (body.operationName === 'ParseSample') {
      return route.fulfill({
        json: { data: { parseSample: { ok: true, documents: 1, tree: INPUT_TREE, issues: [] } } },
      });
    }
    if (body.operationName === 'SaveMappingDraft' && opts.saveErrors) {
      return route.fulfill({
        json: { data: { saveMappingDraft: { mapping: null, errors: opts.saveErrors } } },
      });
    }
    if (body.operationName !== 'MappingStudio') return route.continue();
    const response = await route.fetch();
    const json = (await response.json()) as {
      data: { mapping: { fromMessageType: string; draft: { source: string } | null } };
    };
    json.data.mapping.fromMessageType = 'ORDERS_D96A';
    if (json.data.mapping.draft) json.data.mapping.draft.source = opts.source ?? SECTION_10_MAPPING;
    return route.fulfill({ response, json });
  });
  return seen;
}

async function openStudio(page: Page) {
  await page.goto(studioPath);
  await page.locator('.monaco-editor').first().waitFor();
}

const codeLine = (page: Page, text: string) =>
  page.getByTestId('mapping-code').locator('.view-line').filter({ hasText: text });

const markers = async (page: Page) =>
  JSON.parse((await page.getByTestId('mapping-code').getAttribute('data-markers')) ?? '[]') as {
    startLine: number;
    startColumn: number;
    message: string;
  }[];

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test('Q-481 REQ-GRM-001 the mapping studio loads and checks types under a CSP without eval, with no violation', async ({
  page,
}) => {
  test.slow();
  const violations = await watchCspViolations(page);
  await mockStudio(page, {
    source: SECTION_10_MAPPING.replace("inn.all('SG25/LIN')", "inn.all('SG25/LINX')"),
  });
  const res = await page.goto(studioPath);
  expect(res?.headers()['content-security-policy']).not.toContain("'unsafe-eval'");
  await page.locator('.monaco-editor').first().waitFor();
  // The grammar types are generated and checked in the browser: the wrong path is reported.
  const problems = page.getByTestId('mapping-problems');
  await expect(problems).toContainText('"SG25/LINX"', { timeout: 30_000 });
  await page.waitForLoadState('networkidle');
  expect(violations).toEqual([]);
});

test('REQ-GRM-013 a wrong path or field is a type error', async ({ page }) => {
  test.slow();
  const wrong = SECTION_10_MAPPING.replace("inn.all('SG25/LIN')", "inn.all('SG25/NOPE')").replace(
    "item: lin.get('C212.7140')",
    "item: lin.get('C999.9999')",
  );
  await mockStudio(page, { source: wrong });
  await openStudio(page);
  const problems = page.getByTestId('mapping-problems');
  await expect(problems).toContainText('2 problems', { timeout: 30_000 });
  await expect(problems).toContainText('"SG25/NOPE"');
  await expect(problems).toContainText('"C999.9999"');
});

test('REQ-GRM-013 valid paths and fields are not type errors', async ({ page }) => {
  test.slow();
  // Start from one wrong path: its error proves the generated types are loaded and checked.
  // Fixing it must then leave the valid section 10 example with no problems, and undoing the
  // fix must bring the error back, so both answers come from live checks of the same model.
  await mockStudio(page, {
    source: SECTION_10_MAPPING.replace("inn.all('SG25/LIN')", "inn.all('SG25/LINX')"),
  });
  await openStudio(page);
  const problems = page.getByTestId('mapping-problems');
  await expect(problems).toContainText('1 problem', { timeout: 30_000 });
  await expect(problems).toContainText('"SG25/LINX"');
  await codeLine(page, "inn.all('SG25/LINX')").getByText("'SG25/LINX'").click();
  // `'SG25/LINX')) {`: from the line end, five steps left is just after the X.
  await page.keyboard.press('End');
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await expect(codeLine(page, "inn.all('SG25/LIN')")).toBeVisible();
  await expect(problems).toHaveText('No problems.', { timeout: 30_000 });
  await page.keyboard.press('Control+z');
  await expect(problems).toContainText('"SG25/LINX"', { timeout: 30_000 });
});

test('REQ-GRM-018 hover on paths and fields shows grammar documentation from the right side', async ({
  page,
}) => {
  await mockStudio(page);
  await openStudio(page);
  const hover = page.locator('.monaco-hover').filter({ hasText: 'Layer:' });

  // The grammars load after the editor is drawn. A hover that comes before the studio has taken
  // them in shows nothing, and Monaco keeps that empty hover for the spot until the mouse moves
  // within the editor; leaving the editor is not enough (seen in CI; reproduced by delaying
  // MappingGrammars). So each attempt first rests the mouse on the line's indentation, then hovers
  // the path again.
  const path = codeLine(page, "inn.all('SG25/LIN')");
  await expect(async () => {
    await path.hover({ position: { x: 2, y: 2 } });
    await path.getByText("'SG25/LIN'").hover();
    await expect(hover).toContainText('SG25/LIN Order line', { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await expect(hover).toContainText('Usage: required');
  await expect(hover).toContainText('Identifies one order line.');
  await expect(hover).toContainText("Example: LIN+1++4000862141404:EN'");

  await page.mouse.move(0, 0);
  await codeLine(page, 'lineNumber: lin.get').getByText("'1082'").hover();
  await expect(hover).toContainText('LIN 1082 Order line position');

  await page.mouse.move(0, 0);
  await codeLine(page, "out.set('header'").getByText("'header'").hover();
  await expect(hover).toContainText('Order header');
});

test('REQ-GRM-018 completion inside a path literal lists the next steps with titles', async ({
  page,
}) => {
  // On line 8, inside the drawn viewport: Monaco renders only the visible lines.
  const source = SECTION_10_MAPPING.replace(
    '    const out = ctx.newDoc();',
    "    const out = ctx.newDoc();\n    inn.all('SG25/');",
  );
  await mockStudio(page, { source });
  await openStudio(page);
  await codeLine(page, "inn.all('SG25/');").click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft', { delay: 10 });
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Control+Space');
  const suggest = page.locator('.suggest-widget');
  await expect(suggest).toBeVisible();
  await expect(suggest).toContainText('LIN');
  await expect(suggest).toContainText('QTY');
  await expect(suggest).toContainText('Order line');
});

test('REQ-SCR-001 saving calls saveMappingDraft, then testMapping(draft: true)', async ({
  page,
}) => {
  const seen = await mockStudio(page);
  await openStudio(page);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Tests ran: 1 passed, 2 failed.')).toBeVisible();
  const ops = seen.filter((o) => /SaveMappingDraft|TestMapping/.test(o.operationName));
  expect(ops.map((o) => o.operationName)).toEqual(['SaveMappingDraft', 'TestMapping']);
  expect(ops[0]?.variables.input).toMatchObject({ mappingId: MAPPING_ID });
  expect(ops[1]?.variables).toEqual({ mappingId: MAPPING_ID, draft: true });
  await expect(page.getByRole('button', { name: 'Two-line order (passed)' })).toBeVisible();
});

test('REQ-SCR-001 a compile UserError becomes a marker at its line and column', async ({
  page,
}) => {
  const seen = await mockStudio(page, {
    saveErrors: [
      { field: ['input', 'source', '8', '17'], code: 'MAPPING_ERROR', message: 'Bad import' },
    ],
  });
  await openStudio(page);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByTestId('mapping-save-errors')).toContainText('MAPPING_ERROR: Bad import');
  expect(await markers(page)).toEqual([
    expect.objectContaining({
      startLine: 8,
      startColumn: 17,
      message: 'MAPPING_ERROR: Bad import',
    }),
  ]);
  await expect(page.locator('.squiggly-error').first()).toBeAttached();
  expect(seen.some((o) => o.operationName === 'TestMapping')).toBe(false);
});

test('REQ-SCR-008 REQ-SCR-011 a failing case shows its diff and an error case marks its line', async ({
  page,
}) => {
  await mockStudio(page);
  await openStudio(page);
  await page.getByRole('button', { name: 'Run tests' }).click();
  await page.getByRole('button', { name: 'Two-line order, unit codes (failed)' }).click();
  const diff = page.getByRole('region', { name: 'Structural diff against the expected output' });
  await expect(diff).toContainText('@@ lines/line[1]/unit @@');
  await expect(diff).toContainText('+EA');

  await page.getByRole('button', { name: 'Order for an unknown partner (error)' }).click();
  await expect(page.getByText(/raised MAPPING_ERROR/)).toBeVisible();
  expect(await markers(page)).toEqual([
    expect.objectContaining({ startLine: 12, startColumn: 23 }),
  ]);
  // The cursor moved to the failing line.
  await expect(page.locator('.monaco-editor .line-numbers.active-line-number')).toHaveText('12');
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 the list, studio and publish dialog pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    test.slow();
    await page.emulateMedia({ colorScheme: scheme });
    await mockStudio(page);
    await page.goto('/t/acme/config/mappings');
    await page.getByRole('link', { name: 'ACME-ORDER-JSON' }).waitFor();
    await axeBlocking(page, 'list');
    await page.getByRole('link', { name: 'ACME-ORDER-JSON' }).click();
    await page.locator('.monaco-editor').first().waitFor();
    await page.getByRole('button', { name: 'Run tests' }).click();
    await page.getByRole('button', { name: 'Two-line order, unit codes (failed)' }).click();
    await page.waitForLoadState('networkidle');
    await axeBlocking(page, 'studio');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page
      .getByRole('dialog')
      .getByText(/test cases fail/)
      .waitFor();
    await axeBlocking(page, 'publish dialog');
  });
}

test('REQ-WEB-007 test cases and the publish dialog work by keyboard', async ({ page }) => {
  await mockStudio(page);
  await openStudio(page);
  await page.getByRole('button', { name: 'Run tests' }).focus();
  await page.keyboard.press('Enter');
  const failing = page.getByRole('button', { name: 'Two-line order, unit codes (failed)' });
  await failing.focus();
  await page.keyboard.press('Enter');
  await expect(failing).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Publish', exact: true }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('REQ-API-005 REQ-GRM-015 selecting a case shows its input tree and its output tree', async ({
  page,
}) => {
  const payloads = await servePayloads(page);
  const seen = await mockStudio(page);
  await openStudio(page);
  await page.getByRole('button', { name: 'Two-line order (not run)' }).click();
  const input = page.getByRole('region', { name: 'Input tree' });
  await expect(input.getByRole('button', { name: /^LIN Order line/ })).toBeVisible();
  // The case's input came through inputDownloadUrl and was staged with createUpload(SAMPLE).
  expect(payloads[0]).toMatchObject({ method: 'GET', key: MOCK_TEST_FILE_KEYS.ordersInput });
  expect(payloads[1]).toMatchObject({
    method: 'PUT',
    body: MOCK_TEST_FILES[MOCK_TEST_FILE_KEYS.ordersInput],
  });
  const parse = seen.find((o) => o.operationName === 'ParseSample');
  expect(parse?.variables.uploadKey).toEqual(expect.stringContaining('/uploads/sample/'));

  await input.getByRole('button', { name: /^LIN Order line/ }).hover();
  const hint = page.getByTestId('tree-hint').first();
  await expect(hint).toContainText('SG25/LIN Order line');
  await expect(hint).toContainText('Usage: required');

  await page.getByRole('button', { name: 'Run tests' }).click();
  await page.getByRole('button', { name: 'Two-line order (passed)' }).click();
  const output = page.getByRole('region', { name: 'Produced output' });
  await expect(
    output.getByRole('button', { name: /^orderNumber Order number: PO-1001/ }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open the expected file' })).toHaveAttribute(
    'href',
    new RegExp(`^https://payloads\\.mock\\.invalid/${MOCK_TEST_FILE_KEYS.ordersExpected}\\?`),
  );

  await page.getByRole('button', { name: 'Two-line order, unit codes (failed)' }).click();
  await expect(
    page.getByRole('region', { name: 'Structural diff against the expected output' }),
  ).toContainText('+EA');
  await page.getByRole('button', { name: 'Output', exact: true }).click();
  await expect(output.getByRole('button', { name: /^unit: EA/ }).first()).toBeVisible();
});

test('REQ-SCR-011 both usage warnings appear with their paths after a run', async ({ page }) => {
  await mockStudio(page);
  await openStudio(page);
  await expect(page.getByTestId('usage-warnings')).toBeHidden();
  await page.getByRole('button', { name: 'Run tests' }).click();
  const warnings = page.getByTestId('usage-warnings');
  await expect(warnings).toContainText('header/currency');
  await expect(warnings).toContainText('USAGE_REQUIRED_NOT_SET');
  await expect(warnings).toContainText('SG2/NAD[3035=SU]/C082.1131');
  await expect(warnings).toContainText('USAGE_NOT_USED_READ');
});

test('REQ-GRM-018 completion inside a field literal lists the record fields with titles', async ({
  page,
}) => {
  const source = SECTION_10_MAPPING.replace(
    '    const out = ctx.newDoc();',
    "    const out = ctx.newDoc();\n    for (const lin of inn.all('SG25/LIN')) lin.get('');",
  );
  await mockStudio(page, { source });
  await openStudio(page);
  await codeLine(page, "lin.get('');").click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft', { delay: 10 });
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Control+Space');
  const suggest = page.locator('.suggest-widget');
  await expect(suggest).toBeVisible();
  await expect(suggest).toContainText('1082');
  await expect(suggest).toContainText('Order line position');
  await expect(suggest).toContainText('C212.7140');
});

test('REQ-SCR-010 history lists every version, diffs one against the draft, and opens it read-only', async ({
  page,
}) => {
  await page.goto(historyPath);
  await page.locator('.monaco-editor').first().waitFor();
  const table = page.getByRole('table', { name: 'Mapping versions' });
  await expect(table.getByRole('row')).toHaveCount(3);
  await expect(table.getByRole('row').nth(1)).toContainText('v2draft');
  await expect(table.getByRole('row').nth(2)).toContainText('v1publishedFirst release');
  await page.getByRole('button', { name: 'Diff version 1 with the draft' }).click();
  const diff = page.getByRole('region', { name: 'Diff between version 1 and the draft' });
  await expect(diff.locator('del')).toContainText('export default () => {};');
  await expect(diff.locator('ins')).toContainText('export default (doc) => doc;');
  await page.getByRole('button', { name: 'Open version 1' }).click();
  await expect(page.getByText('Viewing version 1 (published), read-only.')).toBeVisible();
  await expect(codeLine(page, 'export default () => {};')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save draft' })).toBeDisabled();
});

test('CR-020 ?version opens that version read-only at ?line, and an unknown one falls back', async ({
  page,
}) => {
  await page.goto(`${historyPath}?version=1&line=1`);
  await page.locator('.monaco-editor').first().waitFor();
  await expect(page.getByText('Viewing version 1 (published), read-only.')).toBeVisible();
  await expect(page.locator('.monaco-editor .line-numbers.active-line-number')).toHaveText('1');
  await page.goto(`${historyPath}?version=7`);
  await page.locator('.monaco-editor').first().waitFor();
  await expect(page.getByTestId('version-notice')).toContainText(
    'Version 7 does not exist; showing the draft.',
  );
  await expect(codeLine(page, 'export default (doc) => doc;')).toBeVisible();
});

test('CR-020 ?line=12 puts the cursor on line 12', async ({ page }) => {
  await mockStudio(page);
  await page.goto(`${studioPath}?line=12`);
  await page.locator('.monaco-editor').first().waitFor();
  await expect(page.locator('.monaco-editor .line-numbers.active-line-number')).toHaveText('12');
});

test('REQ-API-005 adding a test case uploads both files and saves it with their keys', async ({
  page,
}) => {
  const payloads = await servePayloads(page);
  const seen: Op[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/graphql') && r.method() === 'POST') seen.push(r.postDataJSON());
  });
  await page.goto(historyPath);
  await page.getByRole('button', { name: 'Add test case' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add test case' });
  await dialog.getByLabel('Name').fill(`Case ${RUN}`);
  await dialog.getByLabel('Input file').setInputFiles({
    name: 'in.edi',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from("UNH+1+ORDERS:D:96A:UN'"),
  });
  await dialog.getByLabel('Expected output file').setInputFiles({
    name: 'out.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{}'),
  });
  await dialog.getByLabel('Context fixture (JSON)').fill('{"partners": ');
  await dialog.getByRole('button', { name: 'Save test case' }).click();
  await expect(dialog.getByTestId('test-case-problem')).toContainText('not valid JSON');
  expect(payloads).toEqual([]);
  await dialog.getByLabel('Context fixture (JSON)').fill('{"partners": {"from": "GLOBEX"}}');
  await dialog.getByRole('button', { name: 'Save test case' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: `Case ${RUN} (not run)` })).toBeVisible();
  expect(payloads.map((p) => [p.method, p.body])).toEqual([
    ['PUT', "UNH+1+ORDERS:D:96A:UN'"],
    ['PUT', '{}'],
  ]);
  const upsert = seen.find((o) => o.operationName === 'UpsertMappingTestCase');
  expect(upsert?.variables.input).toEqual({
    mappingId: HISTORY_ID,
    name: `Case ${RUN}`,
    ctxFixture: { partners: { from: 'GLOBEX' } },
    inputUploadKey: payloads[0]?.key,
    expectedUploadKey: payloads[1]?.key,
  });
});

test('REQ-GRM-018 New mapping creates a draft from the skeleton for the chosen types', async ({
  page,
}) => {
  await page.goto('/t/acme/config/mappings');
  await page.getByRole('button', { name: 'New mapping' }).click();
  const dialog = page.getByRole('dialog', { name: 'New mapping' });
  await dialog.getByLabel('Code').fill(`NEW-${RUN}`);
  await dialog.getByLabel('Name').fill('New e2e mapping');
  await dialog.getByLabel('From editype').selectOption('X12');
  await dialog.getByLabel('From message type').fill('850');
  await dialog.getByLabel('To message type').fill('acme_order_v1');
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await page.waitForURL(/\/config\/mappings\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1, name: 'New e2e mapping' })).toBeVisible();
  await expect(codeLine(page, "from: { editype: 'x12', messageType: '850' }")).toBeVisible();
  await expect(page.getByText(/draft v1/)).toBeVisible();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 trees, warnings, history and the test case dialog pass axe in the ${scheme} theme`, async ({
    page,
  }) => {
    test.slow();
    await page.emulateMedia({ colorScheme: scheme });
    await servePayloads(page);
    await mockStudio(page);
    await openStudio(page);
    await page.getByRole('button', { name: 'Run tests' }).click();
    await page.getByRole('button', { name: 'Two-line order (passed)' }).click();
    await page.getByRole('region', { name: 'Input tree' }).waitFor();
    await page.getByRole('region', { name: 'Produced output' }).waitFor();
    await page.getByRole('button', { name: /^LIN Order line/ }).hover();
    await page.waitForLoadState('networkidle');
    await axeBlocking(page, 'trees and warnings');
    await page.goto(historyPath);
    await page.getByRole('button', { name: 'Diff version 1 with the draft' }).click();
    await axeBlocking(page, 'history');
    await page.getByRole('button', { name: 'Add test case' }).click();
    await page.getByRole('dialog', { name: 'Add test case' }).waitFor();
    await axeBlocking(page, 'test case dialog');
    await page.keyboard.press('Escape');
    await page.goto('/t/acme/config/mappings');
    await page.getByRole('button', { name: 'New mapping' }).click();
    await page.getByRole('dialog', { name: 'New mapping' }).waitFor();
    await axeBlocking(page, 'new mapping dialog');
  });
}

/** Presses Tab (or Shift+Tab) until `target` has focus; fails after `max` presses. */
async function tabTo(page: Page, target: Locator, opts: { back?: boolean; max?: number } = {}) {
  for (let i = 0; i < (opts.max ?? 40); i += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press(opts.back ? 'Shift+Tab' : 'Tab');
  }
  await expect(target).toBeFocused();
}

test('REQ-WEB-007 tree hints and the test case dialog work by keyboard', async ({ page }) => {
  await servePayloads(page);
  await mockStudio(page);
  await openStudio(page);
  await page.getByRole('button', { name: 'Two-line order (not run)' }).focus();
  await page.keyboard.press('Enter');
  const lin = page.getByRole('region', { name: 'Input tree' }).getByRole('button', {
    name: /^LIN Order line/,
  });
  await lin.waitFor();
  // Reached with Tab from the case list, so the node is in the tab order.
  await tabTo(page, lin);
  await expect(page.getByTestId('tree-hint').first()).toContainText('SG25/LIN Order line');
  await page.getByRole('button', { name: 'Add test case' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Add test case' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('REQ-WEB-007 the history pane works by keyboard only', async ({ page }) => {
  await page.goto(historyPath);
  await page.locator('.monaco-editor').first().waitFor();
  // From the end of the page, Shift+Tab walks back into the history table.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const compare = page.getByRole('button', { name: 'Diff version 1 with the draft' });
  await tabTo(page, compare, { back: true });
  await page.keyboard.press('Enter');
  await expect(compare).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByRole('region', { name: 'Diff between version 1 and the draft' }),
  ).toBeVisible();
  const open = page.getByRole('button', { name: 'Open version 1' });
  await tabTo(page, open, { back: true, max: 3 });
  await page.keyboard.press('Enter');
  await expect(page.getByText('Viewing version 1 (published), read-only.')).toBeVisible();
  const back = page.getByRole('button', { name: 'Back to the draft' });
  await expect(back).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Viewing version 1 (published), read-only.')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Save draft' })).toBeEnabled();
});

test('REQ-WEB-007 the New mapping dialog works by keyboard only', async ({ page }) => {
  await page.goto('/t/acme/config/mappings');
  const trigger = page.getByRole('button', { name: 'New mapping' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'New mapping' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Code')).toBeFocused();
  // Escape closes it and gives focus back to the trigger.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(dialog.getByLabel('Code')).toBeFocused();
  await page.keyboard.type(`KEY-${RUN}`);
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('Name')).toBeFocused();
  await page.keyboard.type('Keyboard mapping');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('From editype')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('From message type')).toBeFocused();
  await page.keyboard.type('ORDERS_D96A');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('To editype')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('To message type')).toBeFocused();
  await page.keyboard.type('acme_order_v1');
  // Enter in a field submits the form.
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/config\/mappings\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Keyboard mapping' })).toBeVisible();
});

// Last: publishing removes the mock mapping's draft (later saves create a new one).
test('REQ-SCR-011 an admin publishes a failing draft with an override reason', async ({ page }) => {
  const seen = await mockStudio(page);
  await openStudio(page);
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /^Publish Purchase order to Acme JSON v\d+\?$/ });
  await expect(dialog.getByText('Nothing is published yet; the whole draft is new:')).toBeVisible();
  await expect(
    dialog.getByRole('region', { name: 'Diff from the published version' }).locator('ins').first(),
  ).toContainText("import { defineMapping } from '@spur/mapping-sdk';");
  await expect(dialog.getByText(/2 of 3 test cases fail/)).toBeVisible();
  const publish = dialog.getByRole('button', { name: /^Publish version/ });
  await expect(publish).toBeDisabled();
  await dialog.getByLabel('Override reason (required)').fill('Partner fix due Monday');
  await expect(publish).toBeEnabled();
  await publish.click();
  await expect(page.getByText(/^Published version \d+\.$/)).toBeVisible();
  expect(seen.find((o) => o.operationName === 'PublishMapping')?.variables).toEqual({
    mappingId: MAPPING_ID,
    notes: null,
    overrideReason: 'Partner fix due Monday',
  });
});

// The mock API serves Acme's data to every tenant; Ada is an Admin in acme and a
// Viewer (read-only) in globex.
for (const scheme of ['light', 'dark'] as const) {
  for (const [role, tenant] of [
    ['an editor', 'acme'],
    ['a read-only role', 'globex'],
  ] as const) {
    test(`REQ-WEB-007 SC 2.5.3 the mapping history compare button's name contains its visible text for ${role} in the ${scheme} theme`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`/t/${tenant}/config/mappings/${HISTORY_ID}`);
      await page.locator('.monaco-editor').first().waitFor();
      await page.getByRole('table', { name: 'Mapping versions' }).waitFor();
      expect(await labelInNameViolations(page, 'history')).toEqual([]);
      const compare = page.getByRole('button', { name: 'Diff version 1 with the draft' });
      await expectNameContainsText(compare);
      await expectNameContainsText(page.getByRole('button', { name: 'Open version 1' }));
      await compare.click();
      await expect(compare).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('region', { name: 'Diff between version 1 and the draft' }).waitFor();
      expect(await labelInNameViolations(page, 'comparison')).toEqual([]);
    });
  }
}
