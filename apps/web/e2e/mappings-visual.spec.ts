// WP-835 the studio's Code and Visual tabs in the built console against the WP-008 mock API: a
// smoke of switching tabs over one draft, and the parser chunk (Q-970) loading only when the
// Visual tab opens; WP-836: the canvas by keyboard, and axe on the Visual tab in both themes (with
// WP-854's grammar panes beside the canvas); WP-854: a drag from the input pane on an empty
// mapping. The mock's grammar bodies are placeholders, so MappingGrammars is answered with the
// packages/grammar-packs samples and the draft is the section 10 example, as in mappings.spec.
import { expect, type Page, test } from '@playwright/test';
import { jsonOrderGrammar, packGrammar, SECTION_10_MAPPING } from '../test/fixtures/grammars.ts';
import { axeBlocking, signIn, watchCspViolations } from './helpers.ts';

/** MOCK_TEST_IDS.mapping in packages/graphql/src/mocks/mapping-tests.ts. */
const MAPPING_ID = 'f1000000-0000-4000-8000-000000000002';
const studioPath = `/t/acme/config/mappings/${MAPPING_ID}`;
/**
 * A string literal of `@spur/mapping-graph/parse` (a refusal reason in parse.ts): minifying keeps
 * it, so a script holding it is the parser chunk.
 */
const PARSER_MARK = 'the module must end with';

/** A new mapping's script (lib/mappings/types.ts `mappingSkeleton`): nothing mapped yet. */
const EMPTY_MAPPING = `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    return out;
  },
});
`;

async function mockStudio(page: Page, source = SECTION_10_MAPPING): Promise<void> {
  await page.route('**/api/graphql', async (route) => {
    const body = route.request().postDataJSON() as { operationName: string };
    if (body.operationName === 'MappingGrammars') {
      return route.fulfill({ json: { data: { from: [packGrammar], to: [jsonOrderGrammar] } } });
    }
    if (body.operationName !== 'MappingStudio') return route.continue();
    const response = await route.fetch();
    const json = (await response.json()) as {
      data: { mapping: { fromMessageType: string; draft: { source: string } | null } };
    };
    json.data.mapping.fromMessageType = 'ORDERS_D96A';
    if (json.data.mapping.draft) json.data.mapping.draft.source = source;
    return route.fulfill({ response, json });
  });
}

/** URLs of the scripts loaded so far, by the page or its workers, that hold the parser. */
function watchParser(page: Page): { urls: string[]; settle: () => Promise<void> } {
  const urls: string[] = [];
  const reads: Promise<void>[] = [];
  page.context().on('response', (response) => {
    const type = response.request().resourceType();
    if (type !== 'script' && type !== 'other' && !response.url().endsWith('.js')) return;
    reads.push(
      response.text().then(
        (text) => {
          if (text.includes(PARSER_MARK)) urls.push(response.url());
        },
        () => undefined,
      ),
    );
  });
  return { urls, settle: async () => void (await Promise.all(reads)) };
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test('WP-835 AC5 Q-970 other pages never load the parser; the studio loads it when the Visual tab opens', async ({
  page,
}) => {
  test.slow();
  const violations = await watchCspViolations(page);
  const parser = watchParser(page);
  const workers: string[] = [];
  page.on('worker', (w) => workers.push(w.url()));
  await mockStudio(page);
  for (const path of ['/t/acme/', '/t/acme/config/partners', '/t/acme/config/mappings']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
  }
  await page.goto(studioPath);
  await page.locator('.monaco-editor').first().waitFor();
  await page.waitForLoadState('networkidle');
  await parser.settle();
  expect(parser.urls).toEqual([]);
  const before = workers.length;

  await page.getByRole('tab', { name: 'Visual' }).click();
  await expect(page.getByTestId('canvas-node').first()).toBeVisible({ timeout: 30_000 });
  await parser.settle();
  // The parser ran in a worker started by the tab, from a chunk of its own.
  expect(workers.length).toBeGreaterThan(before);
  expect(parser.urls.length).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});

test('WP-835 AC1 a canvas edit shows in the Code tab, and a code edit shows on the canvas', async ({
  page,
}) => {
  test.slow();
  await mockStudio(page);
  await page.goto(studioPath);
  await page.locator('.monaco-editor').first().waitFor();
  await page.getByRole('tab', { name: 'Visual' }).click();
  const form = page.getByRole('form', { name: 'Add a mapping line' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await form.getByLabel('Input field').selectOption('BGM · 1004');
  await form.getByLabel('Output field').selectOption('header · fax');
  await form.getByRole('button', { name: 'Add mapping line' }).click();
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  await page.getByRole('tab', { name: 'Code' }).click();
  const code = page.getByTestId('mapping-code');
  await expect(code.locator('.view-line').filter({ hasText: 'fax:' })).toHaveCount(1);
  // Type a new step above `return out;` and see it on the canvas after the debounce.
  // Monaco renders only the lines in view: from the end of the script, `return out;` is three up.
  await code.locator('.view-line').filter({ hasText: 'fax:' }).click();
  await page.keyboard.press('ControlOrMeta+End');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Home');
  await page.keyboard.type('const extra = po;');
  await page.keyboard.press('Enter');
  await page.getByRole('tab', { name: 'Visual' }).click();
  await expect(
    page.getByRole('list', { name: 'Step order' }).getByText(/const extra = po;/),
  ).toBeVisible();
});

/** Presses ArrowDown on the canvas until the focused node has `name`; fails after `max` presses. */
async function arrowTo(page: Page, name: string, max = 60): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    if (focused === name) return;
    await page.keyboard.press('ArrowDown');
  }
  throw new Error(`no node named ${name} in step order`);
}

async function openVisual(page: Page): Promise<void> {
  await mockStudio(page);
  await page.goto(studioPath);
  await page.locator('.monaco-editor').first().waitFor();
  await page.getByRole('tab', { name: 'Visual' }).click();
  await expect(page.getByTestId('canvas-node').first()).toBeVisible({ timeout: 30_000 });
}

test('WP-836 AC1 the canvas by keyboard: arrows in step order, Space, Space and M map a field', async ({
  page,
}) => {
  test.slow();
  await openVisual(page);
  // One node is the canvas's tab stop; the arrow keys walk the rest in step order.
  const stop = page.locator('.react-flow__node[tabindex="0"]');
  await expect(stop).toHaveCount(1);
  await stop.focus();
  await expect(stop).toHaveAttribute('aria-label', 'Step 1, variable: out');
  await arrowTo(page, 'Step 2, read: BGM · 1004');
  await page.keyboard.press('Space');
  await expect(page.getByRole('status').filter({ hasText: 'as the input field' })).toBeVisible();
  await arrowTo(page, 'Step 4, output field: header · orderNumber');
  await page.keyboard.press('Space');
  await page.keyboard.press('m');
  // WP-922: header · orderNumber is already mapped (to `po`), so M asks first; Replace maps it.
  const ask = page.getByRole('dialog', { name: 'header · orderNumber is already mapped' });
  await ask.getByRole('button', { name: 'Replace' }).focus();
  await page.keyboard.press('Enter');
  await expect(ask).toBeHidden();
  await expect(
    page.getByText('Replaced header · orderNumber in step 4 with BGM · 1004.'),
  ).toBeVisible();
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  // Edges are named by the nodes they join (deliverable 2).
  await expect(page.locator('.react-flow__edge').first()).toHaveAttribute(
    'aria-label',
    /^From step \d+ /,
  );
  // `?` lists the shortcuts; Escape closes the list.
  await page.locator('.react-flow__node[tabindex="0"]').focus();
  await page.keyboard.press('?');
  const help = page.getByRole('dialog', { name: 'Canvas keyboard shortcuts' });
  // A header row and one per shortcut (WP-921 added T, "Move to"; WP-924b Shift+arrow keys).
  await expect(help.getByRole('row')).toHaveCount(14);
  await page.keyboard.press('Escape');
  await expect(help).toBeHidden();

  await page.getByRole('tab', { name: 'Code' }).click();
  await expect(
    page.getByTestId('mapping-code').locator('.view-line').filter({
      hasText: "orderNumber: inn.value('BGM', '1004'),",
    }),
  ).toHaveCount(1);
});

for (const theme of ['light', 'dark'] as const) {
  test(`WP-836 AC2 REQ-WEB-007 the studio with the Visual tab open has no serious axe issue (${theme})`, async ({
    page,
  }) => {
    test.slow();
    await page.emulateMedia({ colorScheme: theme });
    await openVisual(page);
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
      theme === 'dark',
    );
    await axeBlocking(page, `studio, Visual tab (${theme})`);
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
    await page.getByRole('dialog', { name: 'Canvas keyboard shortcuts' }).waitFor();
    await axeBlocking(page, `canvas shortcuts dialog (${theme})`, '[role="dialog"]');
  });
}

test('WP-854 AC10 from an empty mapping, a field dragged from the input pane to the output pane shows in the Code tab', async ({
  page,
}) => {
  test.slow();
  await mockStudio(page, EMPTY_MAPPING);
  await page.goto(studioPath);
  await page.locator('.monaco-editor').first().waitFor();
  await page.getByRole('tab', { name: 'Visual' }).click();
  await expect(page.getByTestId('mapping-canvas')).toBeVisible({ timeout: 30_000 });
  // The panes sit beside or below the canvas, as its width allows; where only one column fits
  // they start closed, so open them by their titles.
  for (const name of ['Input grammar', 'Output grammar']) {
    const pane = page
      .locator('details')
      .filter({ has: page.locator('summary', { hasText: name }) });
    if (!(await pane.evaluate((el) => (el as HTMLDetailsElement).open))) {
      await pane.locator('summary').click();
    }
  }
  const input = page.getByRole('tree', { name: 'Input grammar' });
  const output = page.getByRole('tree', { name: 'Output grammar' });
  await expect(input).toBeVisible();
  await expect(output).toBeVisible();
  // The output pane marks required fields nothing writes yet.
  await output.locator('[data-key="header"]').click();
  const orderNumber = output.locator('[data-key="header#orderNumber"]');
  await expect(orderNumber).toHaveAttribute('data-required', 'missing');
  await input.locator('[data-key="BGM"]').click();
  // The drag as the browser dispatches it (HTML5 drag and drop: dragstart on the handle, then
  // dragenter, dragover and drop on the target, sharing one DataTransfer). Playwright's mouse drag
  // does not start native HTML5 drags here reliably, so the events are dispatched directly.
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  const handle = input.locator('[data-key="BGM#1004"]');
  await handle.dispatchEvent('dragstart', { dataTransfer: transfer });
  for (const type of ['dragenter', 'dragover', 'drop']) {
    await orderNumber.dispatchEvent(type, { dataTransfer: transfer });
  }
  await handle.dispatchEvent('dragend', { dataTransfer: transfer });
  await expect(
    page.getByText('Added a mapping line from BGM · 1004 to header · orderNumber.'),
  ).toBeVisible();
  await expect(orderNumber).toHaveAttribute('data-required', 'set');
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  await page.getByRole('tab', { name: 'Code' }).click();
  await expect(
    page.getByTestId('mapping-code').locator('.view-line').filter({
      hasText: "orderNumber: inn.value('BGM', '1004')",
    }),
  ).toHaveCount(1);
});

test('WP-854 AC5 from an empty mapping, select in each pane and press M; the line shows in the Code tab', async ({
  page,
}) => {
  test.slow();
  await mockStudio(page, EMPTY_MAPPING);
  await page.goto(studioPath);
  await page.locator('.monaco-editor').first().waitFor();
  await page.getByRole('tab', { name: 'Visual' }).click();
  const input = page.getByRole('tree', { name: 'Input grammar' });
  const output = page.getByRole('tree', { name: 'Output grammar' });
  await expect(input).toBeVisible({ timeout: 30_000 });
  const status = page.getByRole('region', { name: 'Mapping canvas' }).locator('p[role="status"]');
  await input.locator('[data-key="BGM"]').focus();
  await page.keyboard.press('Enter');
  await input.locator('[data-key="BGM#1004"]').focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('Chose BGM · 1004 as the input field.');
  await output.locator('[data-key="header"]').focus();
  await page.keyboard.press('Enter');
  await output.locator('[data-key="header#orderNumber"]').focus();
  await page.keyboard.press('Space');
  await expect(status).toHaveText(
    'Chose header · orderNumber as the output field. Press M to map.',
  );
  await page.keyboard.press('m');
  await expect(status).toHaveText('Added a mapping line from BGM · 1004 to header · orderNumber.');
  await page.getByRole('tab', { name: 'Code' }).click();
  await expect(
    page.getByTestId('mapping-code').locator('.view-line').filter({
      hasText: "orderNumber: inn.value('BGM', '1004')",
    }),
  ).toHaveCount(1);
});

for (const width of [1280, 1920]) {
  test(`WP-854 AC1 at ${width} px the grammar panes sit beside the canvas, input left, output right`, async ({
    page,
  }) => {
    test.slow();
    await page.setViewportSize({ width, height: 900 });
    await openVisual(page);
    const box = async (name: string) => {
      const b = await page.getByRole('region', { name }).boundingBox();
      if (!b) throw new Error(`no ${name}`);
      return b;
    };
    const input = await box('Input grammar pane');
    const output = await box('Output grammar pane');
    const canvas = await page.getByTestId('mapping-canvas').boundingBox();
    if (!canvas) throw new Error('no canvas');
    // Side by side, on the canvas's row: the input pane ends before it and the output pane starts
    // after it, and both panes start beside the canvas, not below it.
    expect(input.x + input.width).toBeLessThanOrEqual(canvas.x);
    expect(output.x).toBeGreaterThanOrEqual(canvas.x + canvas.width);
    expect(input.y).toBeLessThan(canvas.y + canvas.height);
    expect(output.y).toBeLessThan(canvas.y + canvas.height);
    expect(canvas.width).toBeGreaterThan(400);
  });
}
