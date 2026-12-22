// WP-511 mapping studio against the WP-008 mock API with the CR-027 test bench mapping (WP-525):
// its test run has one passing, one failing and one error case. The mock's grammar bodies are
// placeholders, so the specs answer MappingGrammars with the packages/grammar-packs ORDERS D.96A
// and JSON order samples, and point the mapping at ORDERS_D96A with the section 10 example as its
// draft. Everything else reaches the mock API. Role-specific behaviour is in the component tests,
// since the mock API runs every request as an admin.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { jsonOrderGrammar, packGrammar, SECTION_10_MAPPING } from '../test/fixtures/grammars.ts';
import { signIn } from './helpers.ts';

/** MOCK_TEST_IDS.mapping in packages/graphql/src/mocks/mapping-tests.ts. */
const MAPPING_ID = 'f1000000-0000-4000-8000-000000000002';
const studioPath = `/t/acme/config/mappings/${MAPPING_ID}`;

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

async function blockingAxe(page: Page, label: string) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const blocking = result.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(blocking.map((v) => `${label}: ${v.id} ${v.help} ${v.nodes[0]?.target}`)).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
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

  await codeLine(page, "inn.all('SG25/LIN')").getByText("'SG25/LIN'").hover();
  await expect(hover).toContainText('SG25/LIN Line item');
  await expect(hover).toContainText('Usage: required');
  await expect(hover).toContainText('To identify a line item and configuration.');
  await expect(hover).toContainText("Example: LIN+1++4000862141404:EN'");

  await page.mouse.move(0, 0);
  await codeLine(page, 'lineNumber: lin.get').getByText("'1082'").hover();
  await expect(hover).toContainText('LIN 1082 Line item number');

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
  await expect(suggest).toContainText('Line item');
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
    await blockingAxe(page, 'list');
    await page.getByRole('link', { name: 'ACME-ORDER-JSON' }).click();
    await page.locator('.monaco-editor').first().waitFor();
    await page.getByRole('button', { name: 'Run tests' }).click();
    await page.getByRole('button', { name: 'Two-line order, unit codes (failed)' }).click();
    await page.waitForLoadState('networkidle');
    await blockingAxe(page, 'studio');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page
      .getByRole('dialog')
      .getByText(/test cases fail/)
      .waitFor();
    await blockingAxe(page, 'publish dialog');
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
