import { expect, type Page, test } from '@playwright/test';
import { axeBlocking, signIn } from './helpers.ts';

// WP-843: the Trace landing page against the mock API. The mock artifacts are of 2026-12-21, so
// the browser clock is set to the mock's "now" (FIXTURE_NOW), which puts them in the last 7 days.

const FIXTURE_NOW = new Date('2026-12-21T12:00:00.000Z');
const art = (n: number) => `f7000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LABEL = 'Business ref, control ref, filename or artifact id';

const graphNode = (page: Page, id: string) =>
  page.getByTestId('lineage-graph').locator(`[data-testid="trace-node"][data-node-id="${id}"]`);

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(FIXTURE_NOW);
});

test('Q-090 REQ-WEB-010 WP-843 AC1 AC11 Trace from the menu, recent files, search, open a trace with partner names', async ({
  page,
}) => {
  await signIn(page, '/t/acme/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Trace' }).click();
  await expect(page).toHaveURL(/\/t\/acme\/trace$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Trace' })).toBeVisible();
  await expect(page.getByText('This screen is not built yet.')).toHaveCount(0);
  const recent = page.getByRole('table', { name: 'Recent inbound files' });
  await expect(
    recent.getByRole('link', { name: 'Open trace of Inbound file orders-4711.edi' }),
  ).toBeVisible();
  await page.getByRole('searchbox', { name: LABEL }).fill('PO-4711');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page).toHaveURL(/\/t\/acme\/trace\?q=PO-4711$/);
  const results = page.getByRole('table', { name: 'Search results' });
  const doc = results.getByRole('link', {
    name: `Open trace of Inbound document PO-4711 (${art(2)})`,
  });
  await expect(doc).toBeVisible();
  // The partner names show, with the code for screen readers.
  await expect(results.getByTitle('Globex Buyer (GLOBEX)').first()).toBeVisible();
  await doc.click();
  await expect(page).toHaveURL(new RegExp(`/t/acme/trace/${art(2)}$`));
  const card = graphNode(page, art(2));
  await expect(card).toContainText('Globex Buyer');
  await expect(card).toContainText('Acme Corp');
  await expect(card.getByTitle('Globex Buyer (GLOBEX)')).toBeVisible();
  // The back button restores the search.
  await page.goBack();
  await expect(page.getByRole('searchbox', { name: LABEL })).toHaveValue('PO-4711');
});

test('REQ-WEB-007 WP-843 AC10 the landing page is usable by keyboard alone', async ({ page }) => {
  await signIn(page, '/t/acme/trace');
  await expect(
    page.getByRole('link', { name: 'Open trace of Inbound file orders-4711.edi' }),
  ).toBeVisible();
  await page.getByRole('searchbox', { name: LABEL }).focus();
  await page.keyboard.type('orders');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\?q=orders$/);
  const result = page
    .getByRole('table', { name: 'Search results' })
    .getByRole('link', { name: `Open trace of Inbound file orders-4711.edi (${art(1)})` });
  await expect(result).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Search', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(result).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/t/acme/trace/${art(1)}$`));
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 WP-843 AC10 the landing page passes axe in the ${scheme} theme, with long partner names`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const long = (code: string) => ({
      id: code,
      code,
      name: `${code} Trading `.repeat(8).slice(0, 80),
    });
    // Partner names of 80 characters, set on the search results as the browser receives them.
    await page.route('**/api/graphql', async (route) => {
      const body = route.request().postDataJSON() as { operationName?: string };
      if (body.operationName !== 'TraceSearch') return route.continue();
      const response = await route.fetch();
      const json = (await response.json()) as {
        data: Record<string, { edges: { node: Record<string, unknown> }[] } | null>;
      };
      for (const conn of Object.values(json.data)) {
        for (const e of conn?.edges ?? [])
          Object.assign(e.node, { fromPartner: long('A'), toPartner: long('B') });
      }
      await route.fulfill({ json });
    });
    await signIn(page, '/t/acme/trace?q=PO-4711');
    const results = page.getByRole('table', { name: 'Search results' });
    await expect(results.getByRole('link').first()).toBeVisible();
    await expect(page.getByRole('table', { name: 'Recent inbound files' })).toBeVisible();
    // Long names are cut with an ellipsis; the arrow and the receiver stay inside the cell.
    const name = results.getByTitle(/^A Trading/).first();
    const box = await name.boundingBox();
    expect(box?.width ?? 0).toBeLessThanOrEqual(256);
    expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(results.getByText('→').first()).toBeVisible();
    await axeBlocking(page, `trace landing (${scheme})`);
    // The trace page of a document, with its partner names.
    await page.goto(`/t/acme/trace/${art(2)}`);
    await expect(graphNode(page, art(2))).toBeVisible();
    await axeBlocking(page, `trace with partner names (${scheme})`);
  });
}
