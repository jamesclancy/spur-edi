import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { signIn } from './helpers.ts';

// WP-008 mock lineage: inbound file 1 → document 2 → translated 3 → enveloped 4 → sent 5, with a
// superseded parse 7 under 1, a translation 8 under 2 and an enveloped file 9 under 3.
const art = (n: number) => `f7000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TRACED = [1, 2, 3, 4, 5, 7, 8, 9].map(art);
const ACME = `/t/acme/trace/${art(3)}`;
// The mock API serves Acme's data to every tenant; Ada is a Viewer in Globex.
const GLOBEX = `/t/globex/trace/${art(3)}`;

const graphNode = (page: Page, id: string) =>
  page.getByTestId('lineage-graph').locator(`[data-testid="trace-node"][data-node-id="${id}"]`);

test('REQ-API-011 AC1 Lineage graph shows every trace node and edge, laid out by stage', async ({
  page,
}) => {
  await signIn(page, ACME);
  const graph = page.getByTestId('lineage-graph');
  await expect(graph.getByTestId('trace-node')).toHaveCount(TRACED.length);
  for (const id of TRACED) await expect(graphNode(page, id)).toBeVisible();
  await expect(graph.locator('.react-flow__edge')).toHaveCount(7);
  // Left to right by stage: received < parsed < translated < enveloped < sent.
  const xs: number[] = [];
  for (const n of [1, 2, 3, 4, 5]) {
    xs.push((await graphNode(page, art(n)).boundingBox())?.x ?? Number.NaN);
  }
  expect(xs).toEqual([...xs].sort((a, b) => a - b));
  expect(new Set(xs).size).toBe(5);
  await expect(graphNode(page, art(3))).toHaveAttribute('aria-current', 'true');
  await expect(graphNode(page, art(4))).toContainText('Overdue');
});

test('AC2 Open any node: selecting a node opens its details and Open navigates to its trace', async ({
  page,
}) => {
  await signIn(page, ACME);
  const details = page.getByTestId('node-details');
  await expect(details.getByRole('heading', { level: 2 })).toContainText('Outbound document');
  await graphNode(page, art(5)).getByRole('button', { name: 'Details' }).click();
  await expect(details.getByRole('heading', { level: 2 })).toHaveText(
    'Outbound file GLOBEX-000000017.edi',
  );
  await expect(details).toContainText('Accepted');
  await graphNode(page, art(1)).getByRole('link', { name: 'Open' }).click();
  await expect(page).toHaveURL(new RegExp(`/t/acme/trace/${art(1)}$`));
  await expect(graphNode(page, art(1))).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('lineage-graph').getByTestId('trace-node')).toHaveCount(
    TRACED.length,
  );
});

test('AC4 a superseded branch is drawn distinctly and can be collapsed and expanded', async ({
  page,
}) => {
  await signIn(page, ACME);
  const old = graphNode(page, art(7));
  await expect(old).toHaveAttribute('data-superseded', 'true');
  await expect(old).toHaveClass(/border-dashed/);
  await old.getByRole('button', { name: 'Collapse branch' }).click();
  await expect(old).toHaveCount(0);
  const placeholder = page.getByTestId('trace-collapsed');
  await expect(placeholder).toContainText('1 artifact hidden');
  await placeholder.getByRole('button', { name: 'Expand branch' }).click();
  await expect(graphNode(page, art(7))).toBeVisible();
});

test('REQ-WEB-004 AC5 download and tree controls are shown for operators and hidden for viewers', async ({
  page,
}) => {
  await signIn(page, ACME);
  const details = page.getByTestId('node-details');
  await expect(details.getByRole('button', { name: 'Download' })).toBeVisible();
  await expect(details.getByRole('button', { name: 'Show tree' })).toBeVisible();
  await page.goto(GLOBEX);
  await expect(page.getByTestId('lineage-graph').getByTestId('trace-node')).toHaveCount(
    TRACED.length,
  );
  await expect(details.getByRole('heading', { level: 2 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show tree' })).toHaveCount(0);
});

test('REQ-WEB-007 AC6 trace list view keyboard navigation reaches, selects and opens every node', async ({
  page,
}) => {
  await signIn(page, ACME);
  await page.getByRole('tab', { name: 'Graph' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true');
  const list = page.getByTestId('lineage-list');
  await expect(list).toBeVisible();
  const reached = new Set<string>();
  for (let i = 0; i < 60 && reached.size < TRACED.length; i++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el?.hasAttribute('aria-pressed')) return null;
      const style = getComputedStyle(el);
      return {
        id: el.closest('li')?.getAttribute('data-node-id') ?? null,
        ring: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 2,
      };
    });
    if (focused?.id) {
      expect(focused.ring, `focus ring on ${focused.id}`).toBe(true);
      reached.add(focused.id);
      if (focused.id === art(9)) {
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('node-details')).toContainText(art(9));
      }
    }
  }
  expect([...reached].sort()).toEqual([...TRACED].sort());
  await list
    .locator(`li[data-node-id="${art(5)}"]`)
    .getByRole('link')
    .focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/t/acme/trace/${art(5)}$`));
});

test('REQ-WEB-007 AC6 keyboard focus on the graph tab never lands outside the visible graph pane', async ({
  page,
}) => {
  // WCAG 2.2 SC 2.4.11 and 2.4.3: canvas card controls are out of the tab order (keyboard users
  // use the List tab), so every focused element in the canvas is inside the graph pane.
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page, ACME);
  const graph = page.getByTestId('lineage-graph');
  await expect(graph.getByTestId('trace-node')).toHaveCount(TRACED.length);
  await expect(graph).toHaveAccessibleDescription(/List tab/);
  await page.getByRole('tab', { name: 'Graph' }).focus();
  let inCanvas = 0;
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      const pane = document.querySelector('[data-testid="lineage-graph"]');
      if (!el || !pane?.contains(el)) return null;
      const r = el.getBoundingClientRect();
      const p = pane.getBoundingClientRect();
      return {
        label: el.getAttribute('aria-label') ?? el.textContent ?? el.tagName,
        onCard: el.closest('[data-testid="trace-node"], [data-testid="trace-collapsed"]') !== null,
        inside:
          r.width > 0 &&
          r.left >= p.left &&
          r.right <= p.right &&
          r.top >= p.top &&
          r.bottom <= p.bottom &&
          r.top >= 0 &&
          r.bottom <= window.innerHeight,
      };
    });
    if (!focused) continue;
    inCanvas++;
    expect(focused.onCard, `card control ${focused.label} is in the tab order`).toBe(false);
    expect(focused.inside, `${focused.label} lies inside the graph pane`).toBe(true);
  }
  // The pan and zoom controls are still reachable.
  expect(inCanvas).toBeGreaterThan(0);
  // Fit view shows the whole lineage inside the pane.
  await graph.getByRole('button', { name: /fit view/i }).click();
  const pane = await graph.boundingBox();
  for (const id of TRACED) {
    const box = await graphNode(page, id).boundingBox();
    expect(box && pane && box.x >= pane.x && box.x + box.width <= pane.x + pane.width).toBe(true);
  }
});

// Mock fixture ids (packages/graphql/src/mocks/fixtures.ts).
const fixture = (kind: string, n: number) =>
  `${kind.padEnd(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('WP-520 AC4 REQ-API-011 REQ-WEB-004 CR-020 a viewer follows node details to per-item config paths', async ({
  page,
}) => {
  await signIn(page, GLOBEX);
  const details = page.getByTestId('node-details');
  await expect(details.getByRole('heading', { level: 2 })).toContainText('Outbound document');
  const href = (name: string) => details.getByRole('link', { name, exact: true });
  await expect(href('Acme Corp (ACME)')).toHaveAttribute(
    'href',
    `/t/globex/config/partners/${fixture('b1', 1)}`,
  );
  await expect(href('Globex Buyer (GLOBEX)')).toHaveAttribute(
    'href',
    `/t/globex/config/partners/${fixture('b1', 2)}`,
  );
  await expect(href('Globex orders (GLOBEX-ORDERS)')).toHaveAttribute(
    'href',
    `/t/globex/config/routes/${fixture('d1', 1)}`,
  );
  const mapping = href('ORDERS to 850 version 1 (published)');
  await expect(mapping).toHaveAttribute(
    'href',
    `/t/globex/config/mappings/${fixture('f1', 1)}?version=1`,
  );
  await graphNode(page, art(5)).getByRole('button', { name: 'Details' }).click();
  await expect(href('Globex AS2 (AS2-OUT)')).toHaveAttribute(
    'href',
    `/t/globex/config/channels/${fixture('c1', 3)}`,
  );
  // REQ-WEB-007: the links are reachable by keyboard, and a viewer can open them.
  const route = href('Globex orders (GLOBEX-ORDERS)');
  await route.focus();
  await expect(route).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/t/globex/config/routes/${fixture('d1', 1)}$`));
  // The link lands on the route item page (WP-515). The mock API answers with the first
  // tenant's data whatever the tenant header says, so the route is found.
  await expect(page.getByRole('heading', { level: 1, name: 'Route GLOBEX-ORDERS' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Not authorized' })).toHaveCount(0);
});

test('WP-523 AC12 REQ-WEB-004 trace node links to a partner and a channel land on their item pages', async ({
  page,
}) => {
  await signIn(page, GLOBEX);
  const details = page.getByTestId('node-details');
  await details.getByRole('link', { name: 'Globex Buyer (GLOBEX)', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/t/globex/config/partners/${fixture('b1', 2)}$`));
  // The mock API answers with the first tenant's data whatever the tenant header says.
  await expect(page.getByRole('heading', { level: 1, name: 'Partner GLOBEX' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Partner not found' })).toHaveCount(0);

  await page.goto(GLOBEX);
  await graphNode(page, art(5)).getByRole('button', { name: 'Details' }).click();
  await details.getByRole('link', { name: 'Globex AS2 (AS2-OUT)', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/t/globex/config/channels/${fixture('c1', 3)}$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Channel AS2-OUT' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Channel not found' })).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`REQ-WEB-007 AC6 trace page passes axe in the ${scheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await signIn(page, ACME);
    await expect(page.getByTestId('lineage-graph').getByTestId('trace-node')).toHaveCount(
      TRACED.length,
    );
    const check = async (what: string) => {
      const result = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
        .analyze();
      const blocking = result.violations.filter(
        (v) => v.impact === 'serious' || v.impact === 'critical',
      );
      expect(blocking.map((v) => `${what}: ${v.id} ${v.help} ${v.nodes[0]?.target}`)).toEqual([]);
    };
    await check('graph');
    await page.getByRole('tab', { name: 'List' }).click();
    await expect(page.getByTestId('lineage-list')).toBeVisible();
    await check('list');
  });
}
