import { readFile } from 'node:fs/promises';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { axeBlocking } from '../helpers.ts';
import { passPresignedRequests, signIn } from './stack-helpers.ts';

// WP-836 journeys of the visual mapper on the local stack (AC4), against the real API, worker and
// console: (1) build the section 10 example on the canvas from a blank mapping with the keyboard
// only, see its test cases pass and publish it (AC1); (2) edit one mapping line of the WP-207
// section 10 sample (the seeded demo mapping DEMO-ORDERS-JSON) on the canvas and see its test case
// pass, with axe on the Visual tab in both themes (AC2); (3) a viewer opens the canvas read-only.
// WP-921 AC6: reorder steps by dragging on the canvas and in the step list, see a refused place's
// reason, do the same move with "Move to" by keyboard, save and see the tests pass, with axe during
// a drag and with the menu open in both themes; the viewer sees no grips.
// WP-922 AC8: drop a field on a mapped field (a connection from its read handle) and replace it,
// then combine another; do the same with the form by keyboard only; cancel and see no change; save
// and see the tests run, with axe on the dialog in both themes; the viewer gets no dialog.
// WP-923 AC7: drag "Format a date" onto the edge into the order date's fmt.date, set the format,
// save and see the test cases run; drag "Look up a code" onto an output field and pick a code list;
// insert a counter with place mode by keyboard only; axe with the palette, place mode and the form
// open in both themes; the viewer sees no palette.
// WP-924b AC7: drag a node, save and publish with the layout in the publish diff, reopen the
// published version and see the node where it was left; nudge one by keyboard only; reset the
// layout; hand-edit the layout comment and see the warning, with axe on the "Move node" control
// and the warning in both themes; the viewer sees the layout and cannot move nodes.
// Tagged e2e-stack. Controls are reached with focus(), as a Tab would, and used with keys only.

const RUN = Date.now().toString(36).toUpperCase();
const DEMO_MAPPING = '01940000-0000-7000-8000-000000001431';
const CASES = new URL(
  '../../../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/cases/',
  import.meta.url,
);

test.describe.configure({ mode: 'serial' });

/** Focuses `target` and presses `key` (Enter by default): a keyboard press of a control. */
async function press(target: Locator, key = 'Enter'): Promise<void> {
  await target.focus();
  await target.press(key);
}

/** Types into a text field from the keyboard. */
async function type(page: Page, field: Locator, text: string): Promise<void> {
  await field.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Delete');
  await page.keyboard.type(text);
}

/**
 * Picks an option of a closed native select with the arrow keys, by its label. A select's name
 * includes its chosen option, so callers find it with a label prefix.
 */
async function choose(page: Page, select: Locator, label: string): Promise<void> {
  await select.focus();
  const { index, current, value } = await select.evaluate((el, want) => {
    const s = el as HTMLSelectElement;
    const i = Array.from(s.options).findIndex((o) => o.label === want);
    return { index: i, current: s.selectedIndex, value: s.options[i]?.value ?? '' };
  }, label);
  expect(index, `option ${label}`).toBeGreaterThanOrEqual(0);
  const key = index > current ? 'ArrowDown' : 'ArrowUp';
  for (let i = 0; i < Math.abs(index - current); i += 1) await page.keyboard.press(key);
  await expect(select).toHaveValue(value);
}

/** Presses ArrowDown on the canvas until the focused node has `name`. */
async function arrowTo(page: Page, name: string, max = 80): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    if (focused === name) return;
    await page.keyboard.press('ArrowDown');
  }
  throw new Error(`no node named ${name} in step order`);
}

/** Adds one of the WP-207 sample's cases to the open mapping through the test case dialog. */
async function addCase(page: Page, id: string, withExpected: boolean): Promise<void> {
  await press(page.getByRole('button', { name: 'Add test case' }));
  const dialog = page.getByRole('dialog', { name: 'Add test case' });
  await type(page, dialog.getByLabel('Name'), `${id} ${RUN}`);
  // A file input opens the system picker, which Playwright stands in for.
  await dialog.getByLabel('Input file').setInputFiles({
    name: 'input.edi',
    mimeType: 'application/octet-stream',
    buffer: await readFile(new URL(`${id}/input.edi`, CASES)),
  });
  if (withExpected) {
    await dialog.getByLabel('Expected output file').setInputFiles({
      name: 'expected.json',
      mimeType: 'application/json',
      buffer: await readFile(new URL(`${id}/expected.json`, CASES)),
    });
  }
  await type(
    page,
    dialog.getByLabel('Context fixture (JSON)'),
    (await readFile(new URL(`${id}/ctx.json`, CASES), 'utf8')).trim(),
  );
  await press(dialog.getByRole('button', { name: 'Save test case' }));
  await expect(dialog).toBeHidden();
}

async function openVisualTab(page: Page): Promise<void> {
  await press(page.getByRole('tab', { name: 'Visual' }));
  await expect(page.getByTestId('canvas-node').first()).toBeVisible({ timeout: 60_000 });
}

test('WP-836 AC1 AC4 @e2e-stack journey: build the section 10 example by keyboard and publish it', async ({
  page,
}) => {
  test.setTimeout(10 * 60_000);
  await passPresignedRequests(page);
  await signIn(page, '/t/acme/config/mappings');
  await press(page.getByRole('button', { name: 'New mapping' }));
  const create = page.getByRole('dialog', { name: 'New mapping' });
  await type(page, create.getByLabel('Code'), `VISUAL-${RUN}`);
  await type(page, create.getByLabel('Name'), `Visual section 10 ${RUN}`);
  await type(page, create.getByLabel('From message type'), 'ORDERS_D96A');
  await type(page, create.getByLabel('To message type'), 'acme_order_v1');
  await press(create.getByRole('button', { name: 'Create draft' }));
  await page.waitForURL(/\/config\/mappings\/[0-9a-f-]{36}$/);
  await expect(page.getByText(/draft v1/)).toBeVisible();

  await addCase(page, 'po-7001', true);
  await addCase(page, 'po-8100-three-lines', true);
  await addCase(page, 'no-qty', false);

  await openVisualTab(page);
  const status = page.getByRole('region', { name: 'Mapping canvas' }).getByRole('status');
  const stepForm = page.getByRole('form', { name: 'Add a step' });
  const lineForm = page.getByRole('form', { name: 'Add a mapping line' });
  const loopForm = page.getByRole('form', { name: 'Add a loop' });

  // ctx.setBusinessRef(BGM 1004) and the order date formatted into a variable.
  await choose(page, stepForm.getByLabel(/^Step/), 'Set the business reference');
  await choose(page, stepForm.getByLabel(/^Business reference/), 'Input: BGM · 1004');
  await press(stepForm.getByRole('button', { name: 'Add step' }));
  await expect(status).toHaveText('Added a step: Set the business reference.');
  await choose(page, stepForm.getByLabel(/^Step/), 'Format a date');
  await type(page, stepForm.getByLabel(/^Variable name/), 'orderDate');
  await choose(page, stepForm.getByLabel(/^Date/), 'Input: DTM · C507.2380');
  await choose(page, stepForm.getByLabel(/^From format/), 'CCYYMMDD');
  await choose(page, stepForm.getByLabel(/^To format/), 'ISO');
  await press(stepForm.getByRole('button', { name: 'Add step' }));
  await expect(status).toHaveText('Added a step: Format a date.');

  // The header: an input field, the variable and a context value.
  for (const [input, output] of [
    ['BGM · 1004', 'header · orderNumber'],
    ['orderDate', 'header · orderDate'],
    ['Sending partner code', 'header · buyer.id'],
  ] as const) {
    await choose(page, lineForm.getByLabel(/^Input field/), input);
    await choose(page, lineForm.getByLabel(/^Output field/), output);
    await press(lineForm.getByRole('button', { name: 'Add mapping line' }));
    await expect(status).toHaveText(`Added a mapping line from ${input} to ${output}.`);
  }

  // For each SG25: fail without an ordered quantity, then one line per item.
  await type(page, loopForm.getByLabel(/^Loop item name/), 'sg');
  await choose(page, loopForm.getByLabel(/^For each/), 'SG25');
  await press(loopForm.getByRole('button', { name: 'Add loop' }));
  await expect(status).toHaveText('Added a loop over SG25.');
  const loop = await stepForm.getByLabel(/^Where/).evaluate((el) =>
    Array.from((el as HTMLSelectElement).options)
      .map((o) => o.label)
      .find((l) => l.endsWith(': for each SG25')),
  );
  expect(loop).toBeDefined();
  await choose(page, stepForm.getByLabel(/^Step/), 'Fail when');
  await choose(page, stepForm.getByLabel(/^Where/), loop as string);
  await choose(page, stepForm.getByLabel(/^Value/), 'Input: SG25/QTY · C186.6060');
  await choose(page, stepForm.getByLabel(/^Test/), 'is missing');
  await type(page, stepForm.getByLabel(/^Tenant code/), 'NO_ORDER_QTY');
  await type(page, stepForm.getByLabel(/^Message/), 'a line has no ordered quantity');
  await press(stepForm.getByRole('button', { name: 'Add step' }));
  await expect(status).toHaveText('Added a step: Fail when.');
  for (const [input, output, filter] of [
    ['SG25/LIN · 1082', 'lines/line · lineNumber', ''],
    ['SG25/LIN · C212.7140', 'lines/line · item', ''],
    ['SG25/QTY · C186.6060', 'lines/line · quantity', 'C186.6063=21'],
  ] as const) {
    await choose(page, lineForm.getByLabel(/^Input field/), input);
    await choose(page, lineForm.getByLabel(/^Output field/), output);
    await choose(page, lineForm.getByLabel(/^Where/), loop as string);
    await type(page, lineForm.getByLabel(/^Only where \(optional\)/), filter);
    await press(lineForm.getByRole('button', { name: 'Add mapping line' }));
    await expect(status).toHaveText(`Added a mapping line from ${input} to ${output}.`);
  }

  // The canvas shows the result in step order, reachable by keyboard.
  await page.locator('.react-flow__node[tabindex="0"]').focus();
  await arrowTo(page, 'Step 7, output field: lines/line · quantity, in for each SG25');

  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: 3 passed, 0 failed\./)).toBeVisible({ timeout: 60_000 });
  await press(page.getByRole('button', { name: 'Publish', exact: true }));
  const publish = page.getByRole('dialog', { name: /^Publish .+ v\d+\?$/ });
  await expect(publish.getByText(/^All 3 test cases pass\.$/)).toBeVisible();
  await type(page, publish.getByLabel('Release notes'), `Built on the canvas ${RUN}`);
  await press(publish.getByRole('button', { name: /^Publish version/ }));
  await expect(page.getByText('Published version 1.')).toBeVisible();
});

test('WP-836 AC2 AC4 @e2e-stack journey: edit one line of the WP-207 sample on the canvas; its tests pass', async ({
  page,
}) => {
  test.setTimeout(6 * 60_000);
  await passPresignedRequests(page);
  await signIn(page, `/t/acme/config/mappings/${DEMO_MAPPING}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await addCase(page, 'po-7001', true);
  await openVisualTab(page);

  // header.orderNumber reads BGM 1004 straight from the input instead of through `po`.
  await page.locator('.react-flow__node[tabindex="0"]').focus();
  await arrowTo(page, 'Step 2, read: BGM · 1004');
  await page.keyboard.press('Space');
  await arrowTo(page, 'Step 4, output field: header · orderNumber');
  await page.keyboard.press('Space');
  await page.keyboard.press('m');
  // WP-922: header · orderNumber is already mapped (to `po`), so M asks first; Replace maps it.
  const ask = page.getByRole('dialog', { name: 'header · orderNumber is already mapped' });
  await press(ask.getByRole('button', { name: 'Replace' }));
  await expect(ask).toBeHidden();
  await expect(
    page.getByText('Replaced header · orderNumber in step 4 with BGM · 1004.'),
  ).toBeVisible();
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
      .toBe(theme === 'dark');
    await axeBlocking(page, `mapping studio, Visual tab (${theme})`);
  }

  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: [1-9]\d* passed, 0 failed\./)).toBeVisible({
    timeout: 60_000,
  });
  await press(page.getByRole('tab', { name: 'Code' }));
  await expect(
    page.locator('.view-line').filter({ hasText: "orderNumber: inn.value('BGM', '1004')," }),
  ).toHaveCount(1);
});

/** Drags with the mouse from the centre of `from` to the centre of `to`, in small steps. */
async function drag(page: Page, from: Locator, to: Locator, release = true): Promise<void> {
  await from.scrollIntoViewIfNeeded();
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  if (!a || !b) throw new Error('nothing to drag from or to');
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  if (release) await page.mouse.up();
}

/** Axe on the studio in both themes, with whatever is open now. */
async function axeBothThemes(page: Page, what: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
      .toBe(theme === 'dark');
    await axeBlocking(page, `${what} (${theme})`);
  }
}

test('WP-921 AC6 AC7 @e2e-stack journey: reorder steps by drag and by "Move to"; the tests still pass', async ({
  page,
}) => {
  test.setTimeout(6 * 60_000);
  await passPresignedRequests(page);
  await signIn(page, `/t/acme/config/mappings/${DEMO_MAPPING}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await addCase(page, 'po-7001', true);
  await openVisualTab(page);
  const canvas = page.getByRole('region', { name: 'Mapping canvas' });
  const status = canvas.getByRole('status');
  const row = (n: number) => canvas.locator(`li[data-step="${n}"]`);
  const node = (n: number) => canvas.locator(`.react-flow__node[aria-label^="Step ${n},"]`).first();
  // The section 10 sample: step 3 sets the business reference, step 4 writes the header.
  await expect(row(3)).toContainText('ctx.setBusinessRef(po);');
  await expect(row(4)).toContainText("out.set('header'");

  // On the canvas: drag step 4's grip onto a node of step 3.
  await drag(page, node(4).getByRole('button', { name: 'Move step 4' }), node(3));
  await expect(status).toHaveText('Moved step 4 to step 3.');
  await expect(row(3)).toContainText("out.set('header'");
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  // In the step list: drag step 3's row grip below step 4, which puts the steps back.
  await drag(page, row(3).locator('[data-grip]'), row(4));
  await expect(status).toHaveText('Moved step 3 to step 4.');
  await expect(row(4)).toContainText("out.set('header'");

  // A refused place: the header write cannot go above the `out` it writes; the row says why.
  await drag(page, row(4).locator('[data-grip]'), row(1), false);
  await expect(status).toHaveText(/^Step 4 cannot go there: .+\.$/);
  await expect(row(1)).toHaveAttribute('data-drop', 'refused');
  await expect(row(1)).toContainText("Can't go here:");
  await axeBothThemes(page, 'mapping studio, a step drag in progress');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(status).toHaveText('Move cancelled. Step 4 stays where it was.');

  // The same move with "Move to", by keyboard only.
  await press(row(4).getByRole('button', { name: 'Move to: step 4' }));
  const menu = page.getByRole('menu', { name: 'Move to: step 4' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Before step 3: ctx.setBusinessRef(po);']);
  await axeBothThemes(page, 'mapping studio, the "Move to" menu open');
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('Moved step 4 to step 3.');
  await expect(row(3).getByRole('button', { name: 'Move to: step 3' })).toBeFocused();

  // Saving after a move runs the test cases, and they pass: the move changed no behaviour.
  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: [1-9]\d* passed, 0 failed\./)).toBeVisible({
    timeout: 60_000,
  });
  // Put the sample's order back for the journeys that follow, and save it.
  await press(row(3).getByRole('button', { name: 'Move step 3 down' }));
  await expect(status).toHaveText('Moved step 3 down.');
  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: [1-9]\d* passed, 0 failed\./)).toBeVisible({
    timeout: 60_000,
  });
});

/** The handle of a canvas node: the read side's source, or an output field's target. */
const handle = (canvas: Locator, name: string, kind: 'source' | 'target') =>
  canvas.locator(`.react-flow__node[aria-label="${name}"] .react-flow__handle.${kind}`);

test('WP-922 AC8 @e2e-stack journey: replace and combine a mapped field by drop and by form; cancel changes nothing', async ({
  page,
}) => {
  test.setTimeout(6 * 60_000);
  await passPresignedRequests(page);
  await signIn(page, `/t/acme/config/mappings/${DEMO_MAPPING}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await addCase(page, 'po-7001', true);
  await openVisualTab(page);
  const canvas = page.getByRole('region', { name: 'Mapping canvas' });
  // While the dialog is open the page behind it is hidden from assistive tech (the canvas region
  // too), so the status line is found by CSS; the dialog says the same.
  const status = page.locator('section[aria-label="Mapping canvas"] [role="status"]');
  const bgm = handle(canvas, 'Step 2, read: BGM · 1004', 'source');
  const orderNumber = handle(canvas, 'Step 4, output field: header · orderNumber', 'target');
  const askFor = (field: string) =>
    page.getByRole('dialog', { name: `${field} is already mapped` });

  // Drop BGM 1004 on header · orderNumber, which step 4 already sets: the dialog asks first.
  await drag(page, bgm, orderNumber);
  const ask = askFor('header · orderNumber');
  await expect(ask).toBeVisible();
  await expect(status).toHaveText(
    'header · orderNumber is already mapped in step 4: choose replace or combine.',
  );
  await expect(ask.getByRole('radio', { name: 'Replace the current value' })).toBeFocused();
  await expect(ask).toContainText("orderNumber: inn.value('BGM', '1004'),");
  // The current value is `po` in the sample, or the BGM read an earlier journey saved.
  await expect(ask).toContainText(/orderNumber: \S.* \?\? inn\.value\('BGM', '1004'\),/);
  await axeBothThemes(page, 'mapping studio, the replace or combine dialog open');
  // Cancel changes nothing.
  await page.keyboard.press('Escape');
  await expect(ask).toBeHidden();
  await expect(status).toHaveText('Not changed.');
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);

  // Drop again and replace.
  await drag(page, bgm, orderNumber);
  await press(ask.getByRole('button', { name: 'Replace' }));
  // An earlier journey may have saved this same line, so the draft need not change here.
  await expect(status).toHaveText('Replaced header · orderNumber in step 4 with BGM · 1004.');

  // Combine another: BGM 1004 onto header · orderDate, used only when the date is missing.
  await drag(page, bgm, handle(canvas, 'Step 4, output field: header · orderDate', 'target'));
  const date = askFor('header · orderDate');
  await expect(date.getByRole('radio', { name: 'Replace the current value' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(
    date.getByRole('radio', { name: 'Combine: use the first that is present' }),
  ).toBeChecked();
  await press(date.getByRole('button', { name: 'Combine' }));
  await expect(status).toHaveText(
    'Combined header · orderDate in step 4 with BGM · 1004: the first that is present.',
  );
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  // The form, by keyboard only: BGM 1004 joined to header · buyer.id as text, with " / ".
  const form = page.getByRole('form', { name: 'Add a mapping line' });
  await choose(page, form.getByLabel(/^Input field/), 'BGM · 1004');
  await choose(page, form.getByLabel(/^Output field/), 'header · buyer.id');
  const submit = form.getByRole('button', { name: 'Add mapping line' });
  await press(submit);
  const buyer = askFor('header · buyer.id');
  await type(page, buyer.getByLabel('Separator for join as text'), ' / ');
  await expect(buyer.getByRole('radio', { name: 'Combine: join as text' })).toBeChecked();
  await expect(buyer).toContainText(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
    "id: `${ctx.partners.from.code ?? ''} / ${inn.value('BGM', '1004') ?? ''}`,",
  );
  // Cancel from the keyboard leaves the draft as it was, and focus goes back to the form.
  await press(buyer.getByRole('button', { name: 'Cancel' }));
  await expect(status).toHaveText('Not changed.');
  await expect(submit).toBeFocused();

  // Saving runs the test cases; replace and "first that is present" keep the sample's outputs.
  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: [1-9]\d* passed, 0 failed\./)).toBeVisible({
    timeout: 60_000,
  });
  await press(page.getByRole('tab', { name: 'Code' }));
  await expect(
    page.locator('.view-line').filter({ hasText: "orderNumber: inn.value('BGM', '1004')," }),
  ).toHaveCount(1);
});

test('WP-923 AC7 @e2e-stack journey: insert functions from the palette by drag and by place mode', async ({
  page,
}) => {
  test.setTimeout(6 * 60_000);
  await passPresignedRequests(page);
  await signIn(page, `/t/acme/config/mappings/${DEMO_MAPPING}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await addCase(page, 'po-7001', true);
  await openVisualTab(page);
  const canvas = page.getByRole('region', { name: 'Mapping canvas' });
  const palette = canvas.getByRole('complementary', { name: 'Functions' });
  const status = page.locator('section[aria-label="Mapping canvas"] [role="status"]');
  await expect(palette.getByRole('button', { name: /^Insert… / })).toHaveCount(8);
  await axeBothThemes(page, 'mapping studio, the function palette');
  const node = (name: string) => canvas.locator(`.react-flow__node[aria-label="${name}"]`);
  /** Picks up a palette function with the mouse and moves it until `to` shows, then over it. */
  const dragFunction = async (label: string, to: () => Locator) => {
    const from = palette.getByRole('button', { name: `Drag ${label}`, exact: true });
    await from.scrollIntoViewIfNeeded();
    const a = await from.boundingBox();
    if (!a) throw new Error(`no ${label} in the palette`);
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 20, a.y + a.height / 2 + 20, { steps: 4 });
    await expect(status).toHaveText(new RegExp(`^Picked up ${label}\\.`));
    // The canvas is below the palette: scroll the target into view while holding the function.
    await to().scrollIntoViewIfNeeded();
    const b = await to().boundingBox();
    if (!b) throw new Error('no drop target');
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
  };

  // Format a date onto the edge from the order date read into fmt.date (step 4). CCYYMMDD to
  // CCYYMMDD keeps the date as it is, so the sample's test case still passes.
  await dragFunction('Format a date', () =>
    canvas.locator('[data-palette-target][data-label="DTM[C507.2005=137] · C507.2380 → fmt.date"]'),
  );
  const date = page.getByRole('dialog', { name: 'Insert Format a date' });
  await expect(date).toBeVisible();
  await expect(date).toContainText("inn.value('DTM[C507.2005=137]', 'C507.2380')");
  await choose(page, date.getByLabel('From format'), 'CCYYMMDD');
  await choose(page, date.getByLabel('To format'), 'CCYYMMDD');
  await expect(date.getByTestId('palette-line')).toContainText(
    "ctx.fmt.date(ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'CCYYMMDD'), 'CCYYMMDD', 'ISO')",
  );
  await axeBothThemes(page, 'mapping studio, the palette form open');
  await press(date.getByRole('button', { name: 'Insert' }));
  await expect(status).toHaveText('Inserted Format a date into step 4: header · orderDate.');
  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: \d+ passed, \d+ failed\./)).toBeVisible({
    timeout: 60_000,
  });

  // Look up a code onto an output field: the whole value is its key; pick a code list.
  await dragFunction('Look up a code', () => node('Step 4, output field: header · orderNumber'));
  const lookup = page.getByRole('dialog', { name: 'Insert Look up a code' });
  await choose(
    page,
    lookup.getByLabel('Code list'),
    'UN/EDIFACT D.96A 1001 (demo subset) (edifact_1001)',
  );
  await expect(lookup.getByTestId('palette-line')).toContainText(
    "orderNumber: ctx.codes.lookup('edifact_1001', ",
  );
  await press(lookup.getByRole('button', { name: 'Insert' }));
  await expect(status).toHaveText('Inserted Look up a code into step 4: header · orderNumber.');

  // A counter with place mode, by keyboard only: Insert…, Enter on an output field, the form,
  // then WP-922's dialog, since the field is mapped.
  await press(palette.getByRole('button', { name: 'Insert… Next counter number' }));
  await expect(status).toHaveText(/^Place mode for Next counter number: /);
  await axeBothThemes(page, 'mapping studio, place mode');
  await arrowTo(page, 'Step 9, output field: lines/line · lineNumber, in for each SG25');
  await page.keyboard.press('Enter');
  const counter = page.getByRole('dialog', { name: 'Insert Next counter number' });
  await type(page, counter.getByLabel('Counter key'), `journey-${RUN}`);
  await expect(counter).toContainText('Order-bound (counter journey-');
  await press(counter.getByRole('button', { name: 'Insert' }));
  const ask = page.getByRole('dialog', { name: 'lines/line · lineNumber is already mapped' });
  await press(ask.getByRole('button', { name: 'Replace' }));
  await expect(status).toHaveText(
    'Replaced lines/line · lineNumber in step 9 with Next counter number.',
  );
  // The counter is a function node of step 9, order-bound, feeding lines/line · lineNumber.
  await expect(
    canvas.locator(
      `.react-flow__node[aria-label="Step 9, function: counters.next, in for each SG25, order-bound (counter journey-${RUN})"]`,
    ),
  ).toHaveCount(1);
});

test('WP-924b AC7 @e2e-stack journey: move a node by drag and by keyboard, publish the layout, reset it', async ({
  page,
  browser,
}) => {
  test.setTimeout(6 * 60_000);
  await passPresignedRequests(page);
  const studio = `/t/acme/config/mappings/${DEMO_MAPPING}`;
  await signIn(page, studio);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await addCase(page, 'po-7001', true);
  await openVisualTab(page);
  const canvas = page.getByRole('region', { name: 'Mapping canvas' });
  const status = page.locator('section[aria-label="Mapping canvas"] [role="status"]');
  const DATE = 'Step 4, output field: header · orderDate';
  const date = canvas.locator(`.react-flow__node[aria-label="${DATE}"]`);
  const placeOf = () => date.evaluate((el) => (el as HTMLElement).style.transform);
  /** The "Move node" buttons, in the toolbar React Flow draws beside node `id`. */
  const moveControl = (id: string | null) =>
    canvas
      .locator(`.react-flow__node-toolbar[data-id="${id}"]`)
      .getByRole('group', { name: 'Move node' });
  /**
   * Waits until the canvas takes edits: nodes are draggable only once the graph has caught up
   * with the draft (a stale canvas is read-only, so a drag or a nudge would do nothing).
   */
  const editable = () => expect(date).toHaveClass(/\bdraggable\b/, { timeout: 30_000 });
  await editable();
  const computed = await placeOf();

  // Drag the node by its body (not its step number, which moves the step).
  await date.scrollIntoViewIfNeeded();
  const box = await date.boundingBox();
  if (!box) throw new Error('no order date node');
  const from = { x: box.x + box.width * 0.6, y: box.y + box.height * 0.75 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 160, from.y + 96, { steps: 10 });
  await page.mouse.up();
  await expect(status).toHaveText(`Moved node ${DATE}`);
  const dragged = await placeOf();
  expect(dragged).not.toBe(computed);
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  // Save and publish: the publish diff shows the layout comment.
  await press(page.getByRole('button', { name: 'Save draft' }));
  await expect(page.getByText(/Tests ran: [1-9]\d* passed, 0 failed\./)).toBeVisible({
    timeout: 60_000,
  });
  const publishButton = page.getByRole('button', { name: 'Publish', exact: true });
  await expect(publishButton).toBeEnabled();
  await press(publishButton);
  const publish = page.getByRole('dialog', { name: /^Publish .+ v\d+\?$/ });
  await expect(
    publish
      .getByRole('region', { name: 'Diff from the published version' })
      .locator('ins')
      .filter({ hasText: '/* spur-layout v1 ' }),
  ).toHaveCount(1);
  // "Publish version N" stays disabled until the dialog's own test run reports back.
  await expect(publish.getByText(/^All \d+ test cases pass\.$/)).toBeVisible({ timeout: 60_000 });
  await type(page, publish.getByLabel('Release notes'), `Tidied the layout ${RUN}`);
  const publishVersion = publish.getByRole('button', { name: /^Publish version/ });
  await expect(publishVersion).toBeEnabled();
  await press(publishVersion);
  const published = page.getByText(/^Published version \d+\.$/);
  await expect(published).toBeVisible();
  const version = Number(/\d+/.exec((await published.textContent()) ?? '')?.[0]);

  // The published version, opened again, shows the node where it was left.
  await page.goto(`${studio}?version=${version}`);
  await openVisualTab(page);
  await expect.poll(placeOf).toBe(dragged);

  // A viewer, in a browser of their own, sees the published layout and cannot move the node.
  const viewerContext = await browser.newContext();
  try {
    const viewer = await viewerContext.newPage();
    await signIn(viewer, studio, 'viewer@spur.local');
    await openVisualTab(viewer);
    const seen = viewer.locator(`.react-flow__node[aria-label="${DATE}"]`);
    await expect
      .poll(() => seen.evaluate((el) => (el as HTMLElement).style.transform))
      .toBe(dragged);
    await expect(seen).not.toHaveClass(/\bdraggable\b/);
    await expect(viewer.getByRole('group', { name: 'Move node' })).toHaveCount(0);
    await expect(viewer.getByRole('button', { name: 'Reset layout' })).toHaveCount(0);
  } finally {
    await viewerContext.close();
  }

  // Back to the mapping: nudge the node by keyboard only.
  await page.goto(studio);
  await openVisualTab(page);
  await expect.poll(placeOf).toBe(dragged);
  await editable();
  await page.locator('.react-flow__node[tabindex="0"]').focus();
  await arrowTo(page, DATE);
  await page.keyboard.press('Shift+ArrowRight');
  await expect(status).toHaveText(`Moved node ${DATE}`);
  await expect.poll(placeOf).not.toBe(dragged);
  await expect(moveControl(await date.getAttribute('data-id'))).toBeVisible();

  // Reset layout asks first, then puts the node back in the computed layout.
  const resetButton = canvas.getByRole('button', { name: 'Reset layout' });
  await expect(resetButton).toBeEnabled();
  await press(resetButton);
  const ask = page.getByRole('dialog', { name: 'Reset the layout?' });
  await expect(ask).toBeVisible();
  await press(ask.getByRole('button', { name: 'Reset', exact: true }));
  await expect(ask).toBeHidden();
  await expect(status).toHaveText('Layout reset');
  await expect.poll(placeOf).toBe(computed);

  // A layout comment edited by hand: the warning, and the computed layout.
  await press(page.getByRole('tab', { name: 'Code' }));
  const code = page.getByTestId('mapping-code');
  await expect(code.locator('.view-line').first()).toBeVisible();
  await code.locator('.view-line').first().click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/* spur-layout v2 */');
  await expect(code.locator('.view-line').filter({ hasText: '/* spur-layout v2 */' })).toHaveCount(
    1,
  );
  await openVisualTab(page);
  const warning = canvas.getByRole('note', { name: 'Saved layout ignored' });
  await expect(warning).toContainText(
    'The saved layout is ignored: the saved layout has version v2',
  );
  await expect.poll(placeOf).toBe(computed);
  await editable();
  await page.locator('.react-flow__node[tabindex="0"]').focus();
  await arrowTo(page, DATE);
  await expect(moveControl(await date.getAttribute('data-id'))).toBeVisible();
  await axeBothThemes(page, 'mapping studio, the layout warning and "Move node"');
});

test('WP-836 AC4 REQ-WEB-004 @e2e-stack journey: a viewer opens the canvas read-only', async ({
  page,
}) => {
  await signIn(page, `/t/acme/config/mappings/${DEMO_MAPPING}`, 'viewer@spur.local');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await openVisualTab(page);
  const canvas = page.getByRole('region', { name: 'Mapping canvas' });
  await expect(canvas.getByRole('list', { name: 'Step order' })).toBeVisible();
  for (const form of ['Add a mapping line', 'Add a loop', 'Add a step']) {
    await expect(page.getByRole('form', { name: form })).toHaveCount(0);
  }
  await expect(canvas.getByRole('button', { name: /^(Move|Remove) step/ })).toHaveCount(0);
  // WP-921 AC6: no step grips, no "Move to" and no drag grips in the step list.
  await expect(canvas.getByRole('button', { name: /^Move to: step/ })).toHaveCount(0);
  await expect(canvas.locator('[data-grip]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save draft' })).toHaveCount(0);
  // WP-923 AC7: no function palette.
  await expect(canvas.getByRole('complementary', { name: 'Functions' })).toHaveCount(0);
  // The keyboard moves around the canvas, and changes nothing.
  await page.locator('.react-flow__node[tabindex="0"]').focus();
  await arrowTo(page, 'Step 2, read: BGM · 1004');
  await page.keyboard.press('Space');
  await expect(canvas.getByRole('status')).toHaveText('The canvas is read-only.');
  await page.keyboard.press('Delete');
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
  // WP-922 AC8: no handle takes a drop, so a viewer never sees the replace or combine dialog.
  await expect(canvas.locator('.react-flow__handle.connectable')).toHaveCount(0);
  await page.keyboard.press('m');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // WP-924b AC7: no node can be moved and the layout cannot be reset.
  const date = canvas.locator(
    '.react-flow__node[aria-label="Step 4, output field: header · orderDate"]',
  );
  await expect(date).not.toHaveClass(/\bdraggable\b/);
  // (The WP-924b journey checks that a viewer sees a published layout, in its own browser.)
  await expect(canvas.getByRole('group', { name: 'Move node' })).toHaveCount(0);
  await expect(canvas.getByRole('button', { name: 'Reset layout' })).toHaveCount(0);
  await arrowTo(page, 'Step 4, output field: header · orderDate');
  await page.keyboard.press('Shift+ArrowRight');
  await expect(canvas.getByRole('status')).toHaveText('The canvas is read-only.');
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
});
