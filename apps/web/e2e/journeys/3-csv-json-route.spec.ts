import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { buildBundleArchive } from '@spur/domain';
import { parse as parseYaml } from 'yaml';
import { eventually, passPresignedRequests, signIn } from './stack-helpers.ts';

// A CSV to JSON route built in the console from nothing and run several times, on the local stack
// (`pnpm --filter @spur/web e2e:journey`, which starts its own `pnpm dev`): two new partners, two
// new `localdir` channels on fresh folders, a CSV grammar, a mapping written in the mapping studio,
// a translation rule and a route between the partners. Each run drops a CSV file into the inbound
// folder, starts the route from the Runs screen and checks the JSON file written to the outbound
// folder and what the console shows. Tagged e2e-stack and csv-json-journey.
//
// Two steps do not go through a form, because the console has none for them (see the PR):
// - The CSV grammar arrives by a config bundle imported on Admin > Bundles: the console can extend
//   shared packs and derive drafts, but not start a grammar from nothing.
// - Each run is started by "Run route now": the worker registers folder watches only at start, so
//   a channel created while it runs is not watched until it restarts (README, Q-289).

const RUN = Date.now().toString(36).toUpperCase();
const DEMO_DIR = process.env.E2E_DEMO_DIR ?? '';
const ROOT = join(DEMO_DIR, `csv-json-${RUN}`);
const IN_DIR = join(ROOT, 'in');
const OUT_DIR = join(ROOT, 'out');

const SENDER = `CSVS-${RUN}`;
const RECEIVER = `CSVR-${RUN}`;
const IN_CHANNEL = `csv-in-${RUN}`.toLowerCase();
const OUT_CHANNEL = `json-out-${RUN}`.toLowerCase();
const ROUTE = `CSV-JSON-${RUN}`;
const ROUTE_NAME = 'E2E CSV to JSON';
const MAPPING = `CSV-JSON-${RUN}`;
/** The CSV grammar's message type, new in every run so that rules of earlier runs never tie. */
const CSV_TYPE = `e2e_order_${RUN.toLowerCase()}`;
/** The JSON target: the dev seed's acme_order_v1 grammar. */
const JSON_TYPE = 'acme_order_v1';

const SAMPLE_GRAMMAR = fileURLToPath(
  new URL(
    '../../../../packages/grammar-packs/samples/csv/acme_order_v1.sample.yaml',
    import.meta.url,
  ),
);

/**
 * The mapping typed into the studio: one JSON order per CSV order, each with its reference. Not
 * indented, so that the editor's own indentation of new lines cannot double up.
 */
const MAPPING_SOURCE = `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
from: { editype: 'csv', messageType: '${CSV_TYPE}' },
to: { editype: 'json', messageType: '${JSON_TYPE}' },
map(inn, ctx) {
for (const order of inn.all('ORDER')) {
const hdr = order.one('HDR');
if (!hdr) return ctx.fail('NO_HEADER', 'an order has no HDR line');
const po = hdr.get('orderNumber') ?? '';
ctx.setBusinessRef(po);
const out = ctx.newDoc();
out.set('header', {
orderNumber: po,
orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
buyer: { id: ctx.partners.from.code, name: hdr.get('buyer.name') },
});
for (const lin of order.all('LIN')) {
out.add('lines').add('line', {
lineNumber: lin.get('lineNumber'),
item: lin.get('item'),
quantity: lin.get('quantity'),
});
}
// One reference per document: setBusinessRef names the input's, emit each output's.
ctx.emit(out, { businessRef: po });
}
},
});
`;

interface Line {
  n: number;
  item: string;
  qty: string;
}
interface Order {
  po: string;
  date: string;
  buyer: string;
  lines: Line[];
}

const csvOf = (orders: Order[]) => {
  const lines = orders.flatMap((o) => [
    `HDR,${o.po},${o.date},${o.buyer}|Springfield`,
    ...o.lines.map((l) => `LIN,${l.n},${l.item},${l.qty}`),
  ]);
  return `${lines.join('\n')}\n`;
};

/** The JSON order the mapping writes for `o`, as the route's partner sends it. */
const jsonOf = (o: Order) => ({
  header: {
    orderNumber: o.po,
    orderDate: `${o.date.slice(0, 4)}-${o.date.slice(4, 6)}-${o.date.slice(6, 8)}`,
    buyer: { id: SENDER, name: o.buyer },
  },
  lines: o.lines.map((l) => ({ lineNumber: l.n, item: l.item, quantity: Number(l.qty) })),
});

/** The good runs: one line, several lines, and two orders in one file. */
const RUNS: { name: string; orders: Order[] }[] = [
  {
    name: 'one line',
    orders: [
      {
        po: `PO-${RUN}-1`,
        date: '20261221',
        buyer: 'ACME Buyer',
        lines: [{ n: 1, item: 'WIDGET-1', qty: '4' }],
      },
    ],
  },
  {
    name: 'several lines',
    orders: [
      {
        po: `PO-${RUN}-2`,
        date: '20261222',
        buyer: 'Globex Stores',
        lines: [
          { n: 1, item: 'WIDGET-1', qty: '12' },
          { n: 2, item: 'GADGET-7', qty: '3.5' },
          { n: 3, item: 'SPROCKET-22', qty: '100' },
          { n: 4, item: 'BOLT-M8', qty: '250' },
        ],
      },
    ],
  },
  {
    name: 'two orders in one file',
    orders: [
      {
        po: `PO-${RUN}-3A`,
        date: '20261223',
        buyer: 'Initech',
        lines: [{ n: 1, item: 'STAPLER-RED', qty: '1' }],
      },
      {
        po: `PO-${RUN}-3B`,
        date: '20261224',
        buyer: 'Initech',
        lines: [
          { n: 1, item: 'PAPER-A4', qty: '10' },
          { n: 2, item: 'TONER-K', qty: '2' },
        ],
      },
    ],
  },
];

// Six minutes a step, not the config's three: on a loaded machine a cold `next dev` can take
// minutes to compile a screen on its first visit (translations, routes, the mapping studio).
test.describe.configure({ mode: 'serial', timeout: 360_000 });

/** A config item's detail page. */
const DETAIL = (kind: string) => new RegExp(`/t/acme/config/${kind}/[0-9a-f-]{36}$`);
/** A page that `next dev` may compile on its first visit (Monaco, detail pages). */
const PAGE_TIMEOUT = 60_000;

test.beforeAll(async () => {
  expect(DEMO_DIR, 'E2E_DEMO_DIR names the demo folder').not.toBe('');
  await mkdir(IN_DIR, { recursive: true });
  await mkdir(OUT_DIR, { recursive: true });
});

// Only this run's folders: against a running `pnpm dev` (E2E_STACK_URL) they would stay in
// .data/demo; a stack the runner started removes its whole demo folder anyway.
test.afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

/** The open dialog (a Next.js dev overlay may be a second `dialog`). */
const dialogOf = (page: Page) => page.locator('[role=dialog][data-state=open]');

/** Saves the open config dialog and waits for it to close. */
async function save(page: Page) {
  const dialog = dialogOf(page);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** Drops a file into the inbound folder: written beside it first, so no poll reads half a file. */
async function drop(name: string, content: string) {
  const tmp = join(ROOT, `.${name}.part`);
  await writeFile(tmp, content);
  await rename(tmp, join(IN_DIR, name));
}

/** How long a run may take, on a busy machine where one local-stack request can stall 60 s. */
const RUN_TIMEOUT = 150_000;

/**
 * Starts the route from the Runs screen and waits until the run ends; returns its status and
 * counts. The screen's "Run route now" result says how the run ended. It stops checking after
 * about two minutes, and on a loaded machine a slow status request can hold it up, so when no
 * final line shows in time the Runs list (reloaded) has the last word.
 */
async function runRoute(page: Page) {
  await page.goto('/t/acme/runs');
  await page
    .getByLabel('Route', { exact: true })
    .selectOption({ label: `${ROUTE} · ${ROUTE_NAME}` });
  await page.getByRole('button', { name: 'Run route now' }).click();
  const final = /^Run (\S+) ended (\w+): \d+ pending, (\d+) ok, (\d+) error$/;
  const ended = page.getByText(final);
  const stopped = page.getByText(/^Run \S+ is still running after \d+ checks/);
  try {
    await expect(ended.or(stopped)).toBeVisible({ timeout: RUN_TIMEOUT });
    if (await ended.isVisible()) {
      const [, id = '', status = '', ok = '', error = ''] =
        final.exec((await ended.textContent()) ?? '') ?? [];
      return { id, status, ok: Number(ok), error: Number(error) };
    }
  } catch {
    // Neither line in time: read the run from the list below.
  }
  // Columns: Started, Trigger, Route, Status, Pending, OK, Error, Duration.
  const newest = page.getByRole('row').filter({ hasText: ROUTE }).first();
  const cell = (n: number) => newest.getByRole('cell').nth(n);
  await eventually(
    page,
    '/t/acme/runs',
    async () => {
      await expect(cell(3)).not.toHaveText('RUNNING', { timeout: 5_000 });
    },
    RUN_TIMEOUT,
  );
  return {
    id: '',
    status: ((await cell(3).textContent()) ?? '').trim(),
    ok: Number(await cell(5).textContent()),
    error: Number(await cell(6).textContent()),
  };
}

/** The files in the outbound folder that are not in `before`, once `count` of them are there. */
async function newOutput(before: Set<string>, count: number): Promise<string[]> {
  let found: string[] = [];
  await expect
    .poll(
      async () => {
        found = (await readdir(OUT_DIR)).filter((f) => !before.has(f));
        return found.length;
      },
      { timeout: RUN_TIMEOUT },
    )
    .toBe(count);
  return found;
}

test('section 17 @e2e-stack @csv-json-journey: create the sender and receiver partners', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  for (const [code, name] of [
    [SENDER, 'E2E CSV sender'],
    [RECEIVER, 'E2E JSON receiver'],
  ] as const) {
    await page.getByRole('button', { name: 'New partner' }).click();
    const dialog = dialogOf(page);
    await dialog.getByLabel(/^Code/).fill(code);
    await dialog.getByLabel(/^Name/).fill(name);
    await save(page);
    await expect(page.getByRole('row').filter({ hasText: code })).toContainText(name);
  }
});

test('section 17 @e2e-stack @csv-json-journey: create the inbound and outbound folder channels', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/channels');
  for (const [code, direction, folder] of [
    [IN_CHANNEL, 'IN', IN_DIR],
    [OUT_CHANNEL, 'OUT', OUT_DIR],
  ] as const) {
    await page.getByRole('button', { name: 'New channel' }).click();
    const dialog = dialogOf(page);
    await dialog.getByLabel('Direction').selectOption(direction);
    await dialog.getByLabel('Type').selectOption('localdir');
    await dialog.getByLabel(/^Code/).fill(code);
    await dialog
      .getByLabel(/^Name/)
      .fill(`E2E ${direction === 'IN' ? 'CSV inbox' : 'JSON outbox'}`);
    await dialog.getByLabel(/^Folder/).fill(folder);
    if (direction === 'IN') {
      await dialog.getByLabel(/^Post action/).selectOption('delete');
      // Files arrive whole (written beside the folder, then renamed in), so no settling time.
      await dialog.getByLabel(/^Min age seconds/).fill('0');
    }
    await save(page);
    await expect(page.getByRole('row').filter({ hasText: code })).toContainText('localdir');
  }
});

test('section 17 @e2e-stack @csv-json-journey: import and publish the CSV grammar', async ({
  page,
}) => {
  // UI gap: no form starts a grammar from nothing, so a bundle with the draft is imported.
  const body = parseYaml(await readFile(SAMPLE_GRAMMAR, 'utf8')) as Record<string, unknown>;
  Object.assign(body, { messageType: CSV_TYPE, title: `E2E order ${RUN} (CSV)` });
  const { bytes } = buildBundleArchive(
    {
      partners: [],
      partnerGroups: [],
      envelopeProfiles: [],
      channels: [],
      routes: [],
      rules: [],
      grammars: [
        {
          code: `csv/${CSV_TYPE}/1`,
          editype: 'csv',
          messageType: CSV_TYPE,
          version: 1,
          status: 'draft',
          extends: null,
          body,
          checksum: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
        },
      ],
      mappings: [],
      codeLists: [],
    },
    {
      bundleId: randomUUID(),
      sourceTenant: 'acme',
      sourceEnv: 'e2e',
      exportedAt: new Date().toISOString(),
      scope: 'selected',
    },
  );
  await passPresignedRequests(page);
  await signIn(page, '/t/acme/admin/bundles');
  const form = page.getByRole('form', { name: 'Upload a bundle' });
  await form.getByLabel('Bundle file').setInputFiles({
    name: `csv-grammar-${RUN}.zip`,
    mimeType: 'application/zip',
    buffer: Buffer.from(bytes),
  });
  await form.getByRole('button', { name: 'Upload and preview' }).click();
  await page.getByRole('button', { name: 'Apply this diff' }).click();
  await expect(page.getByText(/^Import run \S+ ended OK: 1 applied, 0 failed$/)).toBeVisible({
    timeout: 120_000,
  });

  await page.goto('/t/acme/config/grammars');
  await page.getByLabel('Search').fill(CSV_TYPE);
  await page.getByRole('button', { name: 'Apply filters' }).click();
  // Click only once the filtered list is there, then give a cold `next dev` time to compile the
  // grammar page on its first visit.
  await expect(page).toHaveURL(/[?&]search=/);
  const link = page.getByRole('link', { name: new RegExp(CSV_TYPE) }).first();
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(DETAIL('grammars'), { timeout: PAGE_TIMEOUT });
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`E2E order ${RUN}`, {
    timeout: PAGE_TIMEOUT,
  });
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Publish version 1' }).click();
  await expect(page.getByText(`csv · ${CSV_TYPE} v1 · published`)).toBeVisible();
});

test('section 17 @e2e-stack @csv-json-journey: write, test and publish the mapping', async ({
  page,
}) => {
  await passPresignedRequests(page);
  await signIn(page, '/t/acme/config/mappings');
  await page.getByRole('button', { name: 'New mapping' }).click();
  const dialog = page.getByRole('dialog', { name: 'New mapping' });
  await dialog.getByLabel('Code').fill(MAPPING);
  await dialog.getByLabel('Name').fill('E2E CSV order to JSON');
  await dialog.getByLabel('From editype').selectOption('CSV');
  await dialog.getByLabel('From message type').fill(CSV_TYPE);
  await dialog.getByLabel('To editype').selectOption('JSON');
  await dialog.getByLabel('To message type').fill(JSON_TYPE);
  await dialog.getByRole('button', { name: 'Create draft' }).click();
  await expect(page).toHaveURL(DETAIL('mappings'), { timeout: PAGE_TIMEOUT });

  // The studio's editor: replace the skeleton with the mapping, typed as one insertion so that
  // the editor adds no closing brackets of its own.
  const editor = page.locator('.monaco-editor').first();
  await editor.waitFor({ timeout: PAGE_TIMEOUT });
  await editor.locator('.view-lines').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(MAPPING_SOURCE);

  // Publishing needs a passing test case (REQ-SCR-011): the first run's file and its JSON.
  const [first] = RUNS;
  if (first === undefined) throw new Error('no runs');
  await page.getByRole('button', { name: 'Add test case' }).click();
  const caseDialog = page.getByRole('dialog', { name: 'Add test case' });
  await caseDialog.getByLabel('Name').fill(`One line ${RUN}`);
  await caseDialog.getByLabel('Input file').setInputFiles({
    name: 'order.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csvOf(first.orders)),
  });
  await caseDialog.getByLabel('Expected output file').setInputFiles({
    name: 'expected.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(jsonOf(first.orders[0] as Order))),
  });
  await caseDialog
    .getByLabel('Context fixture (JSON)')
    .fill(JSON.stringify({ partners: { from: { code: SENDER } } }));
  await caseDialog.getByRole('button', { name: 'Save test case' }).click();
  await expect(caseDialog).toBeHidden();

  const header = page.getByText(new RegExp(`^${MAPPING} · `));
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(header).toContainText(/draft v\d+/);
  await expect(page.getByText('Tests ran: 1 passed, 0 failed.')).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const publish = page.getByRole('dialog', { name: /^Publish .+ v\d+\?$/ });
  await expect(publish.getByText('All 1 test cases pass.')).toBeVisible();
  await publish.getByLabel('Release notes').fill(`E2E CSV journey ${RUN}`);
  await publish.getByRole('button', { name: /^Publish version/ }).click();
  await expect(page.getByText('Published version 1.')).toBeVisible();
});

test('section 17 @e2e-stack @csv-json-journey: add the translation rule', async ({ page }) => {
  await signIn(page, '/t/acme/config/translations');
  await page.getByRole('button', { name: 'New rule' }).click();
  const dialog = dialogOf(page);
  await dialog.getByLabel(/^From editype/).selectOption('CSV');
  await dialog.getByLabel(/^From message type/).fill(CSV_TYPE);
  await dialog.getByLabel(/^Mapping/).selectOption({ label: MAPPING });
  await save(page);
  await expect(page.getByRole('row').filter({ hasText: CSV_TYPE })).toContainText(MAPPING);
});

test('section 17 @e2e-stack @csv-json-journey: set up the route between the partners', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/routes');
  await page.getByRole('button', { name: 'New route' }).click();
  const dialog = dialogOf(page);
  await dialog.getByLabel(/^Code/).fill(ROUTE);
  await dialog.getByLabel(/^Name/).fill(ROUTE_NAME);
  await dialog.getByRole('button', { name: 'Add inbound legs' }).click();
  const inbound = dialog.getByRole('group', { name: 'Inbound legs 1' });
  await inbound.getByLabel(/^Channel/).selectOption(IN_CHANNEL);
  await inbound.getByLabel(/^Editype/).selectOption('CSV');
  await inbound.getByLabel(/^Message type/).fill(CSV_TYPE);
  await inbound.getByLabel(/^Fixed from partner/).selectOption(SENDER);
  await inbound.getByLabel(/^Fixed to partner/).selectOption(RECEIVER);
  await dialog.getByRole('button', { name: 'Add outbound legs' }).click();
  const outbound = dialog.getByRole('group', { name: 'Outbound legs 1' });
  await outbound.getByLabel(/^Channel/).selectOption(OUT_CHANNEL);
  await save(page);
  const row = page.getByRole('row').filter({ hasText: ROUTE });
  await expect(row).toContainText(ROUTE_NAME);
  await expect(row).toContainText(OUT_CHANNEL);
});

test('section 17 @e2e-stack @csv-json-journey: the saved partner and route open with their values', async ({
  page,
}) => {
  await signIn(page, '/t/acme/config/partners');
  await page
    .getByRole('row')
    .filter({ hasText: SENDER })
    .getByRole('link', { name: SENDER })
    .click();
  await expect(page).toHaveURL(DETAIL('partners'), { timeout: PAGE_TIMEOUT });
  await expect(page.getByLabel(/^Code/)).toHaveValue(SENDER, { timeout: PAGE_TIMEOUT });
  await expect(page.getByLabel(/^Name/)).toHaveValue('E2E CSV sender');

  await page.goto('/t/acme/config/routes');
  await page.getByRole('row').filter({ hasText: ROUTE }).getByRole('link', { name: ROUTE }).click();
  await expect(page).toHaveURL(DETAIL('routes'), { timeout: PAGE_TIMEOUT });
  await expect(page.getByLabel(/^Code/)).toHaveValue(ROUTE, { timeout: PAGE_TIMEOUT });
  const inbound = page.getByRole('group', { name: 'Inbound legs 1' });
  await expect(inbound.getByLabel(/^Message type/)).toHaveValue(CSV_TYPE);
});

for (const [index, run] of RUNS.entries()) {
  test(`section 17 @e2e-stack @csv-json-journey: run ${index + 1}, ${run.name}, writes the JSON`, async ({
    page,
  }) => {
    test.setTimeout(3 * RUN_TIMEOUT);
    const name = `orders-${RUN}-${index + 1}.csv`;
    const before = new Set(await readdir(OUT_DIR));
    await drop(name, csvOf(run.orders));
    await signIn(page, '/t/acme/runs');
    const result = await runRoute(page);
    // The run counts every artifact it made (file, documents, outbound file), all of them ok.
    expect(result).toMatchObject({ status: 'OK', error: 0 });
    expect(result.ok).toBeGreaterThan(run.orders.length);

    // The outbound folder holds one JSON file per order, with the content of the mapping.
    const files = await newOutput(before, run.orders.length);
    const written = await Promise.all(
      files.map(async (f) => JSON.parse(await readFile(join(OUT_DIR, f), 'utf8')) as unknown),
    );
    const byPo = (a: unknown) => (a as { header: { orderNumber: string } }).header.orderNumber;
    written.sort((a, b) => byPo(a).localeCompare(byPo(b)));
    expect(written).toEqual(run.orders.map(jsonOf));
    // Received files are deleted from the inbound folder (post action delete).
    expect(await readdir(IN_DIR)).not.toContain(name);

    // The console shows the run, the received file and each document as done.
    const runs = page.getByRole('row').filter({ hasText: ROUTE });
    await expect(runs).toHaveCount(index + 1);
    await expect(runs.first()).toContainText('MANUAL');
    await expect(runs.first()).toContainText('OK');
    await page.goto('/t/acme/inbound');
    await expect(page.getByRole('row').filter({ hasText: name })).toContainText(IN_CHANNEL);
    await page.goto('/t/acme/documents');
    for (const order of run.orders) {
      const docs = page.getByRole('row').filter({ hasText: order.po });
      // The JSON order, translated for the receiver.
      const out = docs.filter({ hasText: new RegExp(`OUT\\s*${JSON_TYPE}`) });
      await expect(out).toHaveCount(1);
      await expect(out).toContainText(RECEIVER);
      await expect(out).toContainText(/TRANSLATED\s*OK/);
      await expect(docs.filter({ hasText: 'ERROR' })).toHaveCount(0);
    }
    // The CSV file's document, parsed from the sender; its reference is the last order's.
    // Revisit once PR #338 (Q-770, setBusinessRef per emitted document) merges: this asserts
    // today's behaviour for the input document and must be checked against the new rule.
    const last = run.orders.at(-1)?.po ?? '';
    const parsed = page
      .getByRole('row')
      .filter({ hasText: new RegExp(`IN\\s*${CSV_TYPE}\\s*${last}`) });
    await expect(parsed).toHaveCount(1);
    await expect(parsed).toContainText(SENDER);
    await expect(parsed).toContainText(/PARSED\s*OK/);
  });
}

test('section 17 @e2e-stack @csv-json-journey: a malformed CSV file ends its run in error', async ({
  page,
}) => {
  test.setTimeout(3 * RUN_TIMEOUT);
  const name = `broken-${RUN}.csv`;
  const before = new Set(await readdir(OUT_DIR));
  // An unknown record id and an order without its header: the CSV grammar refuses both.
  await drop(name, 'XYZ,not,an,order\nLIN,1,WIDGET-1\n');
  await signIn(page, '/t/acme/runs');
  const result = await runRoute(page);
  // The file itself is received (ok); its parse fails (error) and nothing is translated.
  expect(result.status).toBe('ERROR');
  expect(result.error).toBeGreaterThan(0);
  expect((await readdir(OUT_DIR)).filter((f) => !before.has(f))).toEqual([]);

  const runs = page.getByRole('row').filter({ hasText: ROUTE });
  await expect(runs.first()).toContainText('ERROR');
  await page.goto('/t/acme/errors');
  // The parse error is listed on the sender's document, with the grammar's reason.
  const error = page.getByRole('row').filter({ hasText: SENDER });
  await expect(error).toHaveCount(1);
  await expect(error).toContainText('PARSE_STRUCTURE');
  await expect(error).toContainText('Record XYZ is not defined in the grammar structure');
});
