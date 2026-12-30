// WP-835 the studio's Code and Visual tabs in the built console against the WP-008 mock API: a
// smoke of switching tabs over one draft, and the parser chunk (Q-970) loading only when the
// Visual tab opens. The mock's grammar bodies are placeholders, so MappingGrammars is answered with
// the packages/grammar-packs samples and the draft is the section 10 example, as in mappings.spec.
import { expect, type Page, test } from '@playwright/test';
import { jsonOrderGrammar, packGrammar, SECTION_10_MAPPING } from '../test/fixtures/grammars.ts';
import { signIn, watchCspViolations } from './helpers.ts';

/** MOCK_TEST_IDS.mapping in packages/graphql/src/mocks/mapping-tests.ts. */
const MAPPING_ID = 'f1000000-0000-4000-8000-000000000002';
const studioPath = `/t/acme/config/mappings/${MAPPING_ID}`;
/**
 * A string literal of `@spur/mapping-graph/parse` (a refusal reason in parse.ts): minifying keeps
 * it, so a script holding it is the parser chunk.
 */
const PARSER_MARK = 'the module must end with';

async function mockStudio(page: Page): Promise<void> {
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
    if (json.data.mapping.draft) json.data.mapping.draft.source = SECTION_10_MAPPING;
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
