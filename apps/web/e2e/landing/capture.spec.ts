import { copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Response,
  test,
} from '@playwright/test';
import { ownerConnectionFromEnv } from '../../../../packages/db/src/cli/env.ts';
import { createDbClient, createTenantWithAdmin } from '../../../../packages/db/src/index.ts';
import { eventually, passPresignedRequests, signInAs } from '../journeys/stack-helpers.ts';
import {
  type Box,
  cameraPlan,
  FOCUS,
  type FocusRegion,
  FULL_FRAME,
  type LineRecord,
  transformFor,
} from './camera.ts';
import { loadNarration } from './narration.ts';
import { PACING, waitAfterAction } from './pacing.ts';
import { chooseFile, whenHydrated } from './ready.ts';
import {
  CLIPS,
  type ClipEntry,
  KIT_ADMIN,
  KIT_CSV_FILE,
  KIT_ORDER_OUTPUT,
  KIT_ORDER_REF,
  routeFor,
  SCRIPTED_STEPS,
  SHOTS,
  type ShotEntry,
  TENANT_NAME,
  type Theme,
  VIEWPORT,
} from './shot-list.ts';

// WP-1002 AC1 and AC8: the landing page's screenshots and clips, taken from the real console on
// the local stack (playwright.landing.config.ts, started by `pnpm landing:shots` through
// e2e/stack-run.ts). It creates a fresh tenant with an invented name, imports the starter kit
// through Admin > Config bundles (preview, then apply), drops each kit sample file, runs each kit
// route and waits on the console until every expected file is on Outbound, then photographs each
// shot in both themes and records each clip in its own browser context. Any error answer, failed
// step or missing element fails the capture, so no picture shows a screen the console lacks.
// It writes raw files and capture.json to LANDING_SHOTS_STAGE; shots.ts checks them, strips
// metadata and writes the manifest. Never part of `pnpm test:e2e` or the stack journeys.
// WP-1002b: `next dev` shows a screen before React hydrates it, so every step acts on a control
// only once it is hydrated (ready.ts); a click or file set before then is lost.
// WP-1006: each clip is a narrated walkthrough. Its steps come from its narration file; each
// step's action starts with its line while the camera eases to the line's focus region, and the
// next line waits for the action and the line's measured audio. The raw recording and the timing
// of every line go to capture.json; shots.ts mixes in the voice, encodes and writes the captions.

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const KIT_PACKAGE = join(REPO, 'packages/starter-kit');
const env = (name: string) => {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is not set; run pnpm landing:shots`);
  return value;
};
const STAGE = env('LANDING_SHOTS_STAGE');
const KIT_ROOT = env('LANDING_KIT_ROOT');
const KIT_ZIP = env('LANDING_KIT_ZIP');
const SLUG = env('LANDING_TENANT_SLUG');
/** WP-1006: each clip line's measured audio length, from the voice run before the capture. */
const VOICE_PLAN = env('LANDING_VOICE_PLAN');
/** `pnpm landing:clips` records the clips only and leaves the stills as they are. */
const CLIPS_ONLY = process.env.LANDING_CLIPS_ONLY === '1';
/** The kit's routes and the sample folder each takes its files from. */
const KIT_ROUTES: Record<string, string> = {
  'KIT-CSV-JSON': 'csv-to-json',
  'KIT-FIXED-CSV': 'fixed-to-csv',
  'KIT-JSON-X12': 'json-to-x12',
  'KIT-JSON-XML': 'json-to-xml',
  'KIT-X12-JSON': 'x12-to-json',
  'KIT-XML-PASS': 'xml-passthrough',
};
/** `next dev` compiles a route on its first visit. */
const PAGE_TIMEOUT = 90_000;
const RUN_TIMEOUT = 180_000;
/** A short pause inside a step, between key presses, so a viewer can follow them. */
const PACE_MS = 500;
/** The Next.js dev tools badge is not part of the console: hidden in every picture and clip. */
const HIDE_DEV_TOOLS = 'nextjs-portal { display: none !important; }';

test.describe.configure({ timeout: 40 * 60_000 });

const path = (route: string) => routeFor(route, SLUG);

/**
 * Opens a console route and fails on an error answer or an error page (AC8). It returns once the
 * shell is hydrated: the search palette marks itself ready when it listens (as monitoring.spec.ts).
 */
async function open(page: Page, route: string): Promise<void> {
  const response: Response | null = await page.goto(path(route), { timeout: PAGE_TIMEOUT });
  expect(response?.status() ?? 0, `${route} answers without an error`).toBeLessThan(400);
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible({
    timeout: PAGE_TIMEOUT,
  });
  await page.locator('button[data-shortcuts="ready"]').waitFor({ timeout: PAGE_TIMEOUT });
  await expectNoErrorPage(page, route);
}

async function expectNoErrorPage(page: Page, where: string): Promise<void> {
  const error = page.getByRole('heading', {
    name: /not found|not authorized|something went wrong|error/i,
  });
  await expect(error, `${where} shows no error page`).toHaveCount(0);
}

const rowOf = (page: Page, text: string): Locator =>
  page.getByRole('row').filter({ hasText: text }).first();

/** The owner's database session for the tenant bootstrap (the same as `migrate create-tenant`). */
async function createTenant(): Promise<{ created: boolean; adminAssigned: boolean }> {
  const port = process.env.E2E_POSTGRES_PORT;
  const client = createDbClient(
    ownerConnectionFromEnv({ ...process.env, ...(port ? { SPUR_POSTGRES_PORT: port } : {}) }),
  );
  try {
    return await createTenantWithAdmin(
      client.db,
      { slug: SLUG, name: TENANT_NAME, adminEmail: KIT_ADMIN.email },
      { clock: { now: () => new Date() } },
    );
  } finally {
    await client.close();
  }
}

/** The kit's sample files: their route folder and name (packages/starter-kit/samples). */
async function kitSamples(): Promise<{ folder: string; name: string }[]> {
  const root = join(KIT_PACKAGE, 'samples');
  const out: { folder: string; name: string }[] = [];
  for (const folder of (await readdir(root)).sort()) {
    for (const name of (await readdir(join(root, folder))).sort()) out.push({ folder, name });
  }
  return out;
}

/** The files the kit's routes deliver (packages/starter-kit/expected). */
async function kitOutputs(): Promise<string[]> {
  const root = join(KIT_PACKAGE, 'expected');
  const out: string[] = [];
  for (const folder of (await readdir(root)).sort())
    out.push(...(await readdir(join(root, folder))));
  return out.sort();
}

/** Starts a kit route once on Runs and returns how many items the run ended OK with. */
async function runOnce(page: Page, code: string): Promise<number> {
  await open(page, '/t/{tenant}/runs');
  const select = page.getByLabel('Route', { exact: true });
  // The route options load after the page renders.
  const option = select.locator('option').filter({ hasText: `${code} · ` });
  await expect(option, `Runs offers the route ${code}`).toHaveCount(1, { timeout: PAGE_TIMEOUT });
  await select.selectOption({ label: (await option.textContent())?.trim() ?? code });
  const run = page.getByRole('button', { name: 'Run route now' });
  await whenHydrated(run);
  await run.click();
  const final = /^Run \S+ ended (\w+): (\d+) pending, (\d+) ok, (\d+) error$/;
  const ended = page.getByText(final);
  const still = page.getByText(/^Run \S+ is still running after \d+ checks/);
  await expect(ended.or(still)).toBeVisible({ timeout: RUN_TIMEOUT });
  if (await ended.isVisible()) {
    await expect(ended, `the route ${code} runs OK`).toContainText(
      /ended OK: 0 pending, \d+ ok, 0 error/,
    );
    return Number(final.exec((await ended.textContent()) ?? '')?.[3] ?? 0);
  }
  // The Runs list has the last word: Started, Trigger, Route, Status, Pending, OK, …
  const row = rowOf(page, code);
  await eventually(
    page,
    path('/t/{tenant}/runs'),
    async () => {
      await expect(row.getByRole('cell').nth(3)).toHaveText('OK', { timeout: 5_000 });
    },
    RUN_TIMEOUT,
  );
  return Number((await row.getByRole('cell').nth(5).textContent())?.trim() ?? 0);
}

/**
 * Runs a kit route until it has taken in its sample files. A folder channel takes a file once it
 * is stable, on the poll after the one that first saw it, so the first run may end OK with none.
 */
async function runRoute(page: Page, code: string, files: number): Promise<void> {
  let taken = 0;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    taken += await runOnce(page, code);
    if (taken >= files) return;
    await page.waitForTimeout(2_000);
  }
  throw new Error(`the route ${code} took in ${taken} of its ${files} sample files`);
}

/** What each shot does on its route before the picture (the entry's `reach`). */
const REACH: Record<string, (page: Page) => Promise<void>> = {
  trace: async (page) => {
    await page
      .getByRole('link', { name: `Open trace for ${KIT_ORDER_OUTPUT}`, exact: true })
      .click();
    await expect(page).toHaveURL(/\/trace\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
    const main = page.getByRole('main');
    await expect(main).toContainText(KIT_CSV_FILE, { timeout: PAGE_TIMEOUT });
    await expect(main).toContainText(KIT_ORDER_OUTPUT);
  },
  'visual-mapper': async (page) => {
    await page.getByRole('link', { name: 'KIT-CSV-TO-JSON', exact: true }).click();
    await expect(page).toHaveURL(/\/config\/mappings\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
    await clickHydrated(page.getByRole('tab', { name: 'Visual' }));
    await expect(page.getByTestId('canvas-node').first()).toBeVisible({ timeout: PAGE_TIMEOUT });
    await showCanvas(page);
  },
  'grammar-tree': async (page) => {
    await page.getByRole('link', { name: 'ZZ_DEMO_ORDER', exact: true }).click();
    await expect(page).toHaveURL(/\/config\/grammars\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
    const tree = page.getByRole('tree', { name: 'Grammar structure' });
    await expect(tree.getByRole('treeitem').first()).toBeVisible({ timeout: PAGE_TIMEOUT });
    // The YAML editor loads after the tree: the picture shows both.
    const editor = page.getByTestId('grammar-yaml').locator('.monaco-editor .view-lines');
    await expect(editor).toContainText('transactionSetId: ZZ1', { timeout: PAGE_TIMEOUT });
  },
  outbound: async (page) => {
    await expect(rowOf(page, KIT_ORDER_OUTPUT)).toBeVisible();
  },
  'route-form': async (page) => {
    await page.getByRole('link', { name: 'KIT-CSV-JSON', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Route KIT-CSV-JSON' })).toBeVisible({
      timeout: PAGE_TIMEOUT,
    });
    await expect(page.getByRole('group', { name: 'Inbound legs 1' })).toBeVisible();
  },
  'documents-search': async (page) => {
    const reference = page.getByLabel('Business reference', { exact: true });
    await whenHydrated(reference);
    await reference.fill(KIT_ORDER_REF);
    await clickHydrated(page.getByRole('button', { name: 'Apply filters' }));
    await expect(page).toHaveURL(new RegExp(`[?&]businessRef=${KIT_ORDER_REF}(?:&|$)`));
    // The list keeps the previous rows while it fetches: wait until every row is the filtered one.
    const rows = page
      .getByRole('table', { name: 'Documents' })
      .getByRole('row')
      .filter({ has: page.getByRole('cell') });
    await expect
      .poll(
        async () => {
          const texts = await rows.allInnerTexts();
          return texts.length > 0 && texts.every((text) => text.includes(KIT_ORDER_REF));
        },
        { timeout: PAGE_TIMEOUT, message: `every Documents row shows ${KIT_ORDER_REF}` },
      )
      .toBe(true);
  },
};

/** Clicks a control once React has hydrated it, so the click is not lost. */
async function clickHydrated(control: Locator): Promise<void> {
  await whenHydrated(control);
  await control.click();
}

/** Scrolls the mapping canvas into the window: it starts below the palette, off screen. */
async function showCanvas(page: Page): Promise<void> {
  const canvas = page.locator('.react-flow').first();
  await canvas.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(page.getByTestId('canvas-node').first()).toBeInViewport();
}

/** Sets a form control: a select by option value or label, any other field by filling it. */
async function setValue(control: Locator, value: string): Promise<void> {
  const isSelect = await control.evaluate((el) => el instanceof HTMLSelectElement);
  if (isSelect) await control.selectOption(value);
  else await control.fill(value);
}

/**
 * WP-1006 deliverable 4: the capture's own pointer highlight, drawn on the control each step acts
 * on so the viewer sees where the click lands. It is a page element the capture adds, never the
 * console's; it moves with the camera because it sits in the transformed page.
 */
const POINTER_CSS = `#spur-capture-pointer { position: absolute; z-index: 2147483647; width: 40px; height: 40px;
margin: -20px 0 0 -20px; border: 3px solid #c2410c; border-radius: 50%; background: rgb(194 65 12 / 0.15);
pointer-events: none; opacity: 0; transition: left 350ms ease-in-out, top 350ms ease-in-out, opacity 200ms; }`;

/** Moves the pointer highlight onto a control, then clicks it once React has hydrated it. */
async function pointAndClick(control: Locator): Promise<void> {
  await pointAt(control);
  await clickHydrated(control);
}

async function pointAt(control: Locator): Promise<void> {
  await control.scrollIntoViewIfNeeded();
  const centre = await control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cam = (window as { __spurCamera?: { tx: number; ty: number; scale: number } })
      .__spurCamera ?? { tx: 0, ty: 0, scale: 1 };
    return {
      x: (r.x + r.width / 2 + window.scrollX - cam.tx) / cam.scale,
      y: (r.y + r.height / 2 + window.scrollY - cam.ty) / cam.scale,
    };
  });
  await control.page().evaluate((at) => {
    const ring = document.getElementById('spur-capture-pointer');
    if (ring === null) return;
    ring.style.left = `${at.x}px`;
    ring.style.top = `${at.y}px`;
    ring.style.opacity = '1';
  }, centre);
  // The ring's eased move (350 ms) finishes before the click.
  await control.page().waitForTimeout(400);
}

/**
 * Eases the camera to a focus region (CR-178 section 7): a CSS transform on the page, so text is
 * redrawn sharp at the zoomed size. Waits for the region to be on screen; returns its box in page
 * coordinates, or undefined for the full frame.
 */
async function moveCamera(page: Page, region: FocusRegion | undefined): Promise<Box | undefined> {
  let box: Box | undefined;
  let target = { tx: 0, ty: 0, scale: 1 };
  if (region?.selector !== undefined) {
    const found = page.locator(region.selector).first();
    await expect(found, `the focus region ${region.selector} is on screen`).toBeVisible({
      timeout: PAGE_TIMEOUT,
    });
    const m = await found.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const cam = (window as { __spurCamera?: { tx: number; ty: number; scale: number } })
        .__spurCamera ?? { tx: 0, ty: 0, scale: 1 };
      return {
        r: { x: r.x, y: r.y, width: r.width, height: r.height },
        scroll: { x: window.scrollX, y: window.scrollY },
        cam,
      };
    });
    box = {
      x: (m.r.x + m.scroll.x - m.cam.tx) / m.cam.scale,
      y: (m.r.y + m.scroll.y - m.cam.ty) / m.cam.scale,
      width: m.r.width / m.cam.scale,
      height: m.r.height / m.cam.scale,
    };
    target = transformFor(box, region.scale, page.viewportSize() ?? VIEWPORT, m.scroll);
  }
  await page.evaluate(
    ({ t, ms }) => {
      const html = document.documentElement;
      html.style.transformOrigin = '0 0';
      html.style.transition = `transform ${ms}ms cubic-bezier(0.65, 0, 0.35, 1)`;
      html.style.transform = `translate(${t.tx}px, ${t.ty}px) scale(${t.scale})`;
      (window as { __spurCamera?: typeof t }).__spurCamera = t;
    },
    { t: target, ms: CAMERA_MOVE_MS },
  );
  return box;
}

const CAMERA_MOVE_MS = 700;

/**
 * Each clip's scripted steps after its start route, one per narration line (SCRIPTED_STEPS).
 * A step starts with its line and does what the line says; the camera moves at the same time.
 */
const STEPS: Record<string, Record<string, (page: Page) => Promise<void>>> = {
  'build-route': {
    'open-form': async (page) => {
      await pointAndClick(page.getByRole('button', { name: 'New route' }));
      await expect(page.locator('[role=dialog][data-state=open]')).toBeVisible();
    },
    'code-name': async (page) => {
      const dialog = page.locator('[role=dialog][data-state=open]');
      const code = dialog.getByLabel(/^Code/);
      await pointAt(code);
      await code.pressSequentially('KIT-TOUR', { delay: 60 });
      const name = dialog.getByLabel(/^Name/);
      await pointAt(name);
      await name.pressSequentially('Kit tour: CSV orders to JSON', { delay: 40 });
    },
    'inbound-leg': async (page) => {
      const dialog = page.locator('[role=dialog][data-state=open]');
      await pointAndClick(dialog.getByRole('button', { name: 'Add inbound legs' }));
      const inbound = dialog.getByRole('group', { name: 'Inbound legs 1' });
      for (const [field, value] of [
        ['Channel', 'KIT-CSV-JSON-IN'],
        ['Editype', 'CSV'],
        ['Message type', 'kit_order_v1'],
        ['Fixed from partner', 'KIT-NORTH'],
        ['Fixed to partner', 'KIT-HOME'],
      ] as const) {
        const control = inbound.getByLabel(new RegExp(`^${field}`)).first();
        await pointAt(control);
        await setValue(control, value);
      }
    },
    'outbound-leg': async (page) => {
      const dialog = page.locator('[role=dialog][data-state=open]');
      await pointAndClick(dialog.getByRole('button', { name: 'Add outbound legs' }));
      const channel = dialog
        .getByRole('group', { name: 'Outbound legs 1' })
        .getByLabel(/^Channel/)
        .first();
      await pointAt(channel);
      await setValue(channel, 'KIT-CSV-JSON-OUT');
    },
    review: async (page) => {
      await expect(page.getByRole('group', { name: 'Outbound legs 1' })).toBeVisible();
    },
    close: async (page) => {
      await page.keyboard.press('Escape');
      await expect(page.locator('[role=dialog][data-state=open]')).toBeHidden();
    },
  },
  'edit-mapping': {
    'open-list': async (page) => {
      await expect(page.getByRole('link', { name: 'KIT-CSV-TO-JSON', exact: true })).toBeVisible();
    },
    'open-mapping': async (page) => {
      await pointAndClick(page.getByRole('link', { name: 'KIT-CSV-TO-JSON', exact: true }));
      await expect(page).toHaveURL(/\/config\/mappings\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
      await expect(page.getByRole('tablist', { name: 'Mapping views' })).toBeVisible({
        timeout: PAGE_TIMEOUT,
      });
    },
    'visual-tab': async (page) => {
      await pointAndClick(page.getByRole('tab', { name: 'Visual' }));
      await expect(page.getByTestId('canvas-node').first()).toBeVisible({ timeout: PAGE_TIMEOUT });
      await showCanvas(page);
    },
    canvas: async (page) => {
      const node = page.locator('.react-flow__node[tabindex="0"]').first();
      await whenHydrated(node);
      await pointAt(node);
      await node.focus();
      for (let i = 0; i < 2; i += 1) {
        await page.waitForTimeout(PACE_MS);
        await page.keyboard.press('ArrowDown');
      }
    },
    keyboard: async (page) => {
      for (let i = 0; i < 3; i += 1) {
        await page.waitForTimeout(PACE_MS);
        await page.keyboard.press('ArrowDown');
      }
    },
    'wrap-up': async () => {},
  },
  'track-document': {
    'open-inbound': async (page) => {
      await expect(
        page.getByRole('link', { name: `Open trace for ${KIT_CSV_FILE}`, exact: true }),
      ).toBeVisible();
    },
    'open-trace': async (page) => {
      await pointAndClick(
        page.getByRole('link', { name: `Open trace for ${KIT_CSV_FILE}`, exact: true }),
      );
      await expect(page).toHaveURL(/\/trace\/[0-9a-f-]{36}$/, { timeout: PAGE_TIMEOUT });
      await expect(page.getByRole('main')).toContainText(KIT_ORDER_OUTPUT, {
        timeout: PAGE_TIMEOUT,
      });
    },
    lineage: async (page) => {
      await expect(page.getByTestId('lineage-graph')).toBeVisible();
    },
    documents: async () => {},
    outputs: async (page) => {
      await expect(page.getByTestId('lineage-graph')).toContainText(KIT_ORDER_OUTPUT);
    },
    details: async (page) => {
      const details = page
        .getByTestId('lineage-graph')
        .getByRole('button', { name: new RegExp(`^Details of .*${KIT_ORDER_OUTPUT}`) })
        .first();
      await pointAndClick(details);
      await expect(page.getByRole('complementary', { name: 'Node details' })).toContainText(
        KIT_ORDER_OUTPUT,
      );
    },
    'wrap-up': async () => {},
  },
};

/** The start route's screen is ready: what the clip's first step needs is on screen. */
const READY: Record<string, (page: Page) => Promise<void>> = {
  'build-route': async (page) => {
    const button = page.getByRole('button', { name: 'New route' });
    await expect(button).toBeVisible();
    await whenHydrated(button);
  },
  'edit-mapping': async (page) => {
    await expect(page.getByRole('link', { name: 'KIT-CSV-TO-JSON', exact: true })).toBeVisible();
  },
  'track-document': async (page) => {
    await expect(
      page.getByRole('link', { name: `Open trace for ${KIT_CSV_FILE}`, exact: true }),
    ).toBeVisible();
  },
};

interface Record_ {
  kind: 'image' | 'clip';
  id: string;
  theme?: Theme;
  file: string;
  poster?: string;
  /** WP-1006: each narration line's timing, camera and region, and the recording's length. */
  lines?: LineRecord[];
  totalMs?: number;
}

/** The voice run's measured line lengths, by clip and step. */
async function voicePlan(): Promise<Record<string, Record<string, number>>> {
  return JSON.parse(await readFile(VOICE_PLAN, 'utf8')) as Record<string, Record<string, number>>;
}

async function picture(page: Page, file: string): Promise<void> {
  await page.screenshot({
    path: join(STAGE, file),
    animations: 'disabled',
    caret: 'hide',
    style: HIDE_DEV_TOOLS,
  });
}

async function takeShot(page: Page, shot: ShotEntry, theme: Theme, records: Record_[]) {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await open(page, shot.route);
  const reach = REACH[shot.id];
  if (reach === undefined) throw new Error(`no capture steps for the shot ${shot.id}`);
  await reach(page);
  await expectNoErrorPage(page, shot.id);
  const file = `shots/${shot.id}-${theme}.png`;
  await picture(page, file);
  records.push({ kind: 'image', id: shot.id, theme, file });
}

async function recordClip(
  browser: Browser,
  state: Awaited<ReturnType<BrowserContext['storageState']>>,
  clip: ClipEntry,
  audio: Record<string, number>,
  records: Record_[],
) {
  const steps = STEPS[clip.id];
  const ready = READY[clip.id];
  if (steps === undefined || ready === undefined)
    throw new Error(`no steps for the clip ${clip.id}`);
  expect(Object.keys(steps), `the steps of ${clip.id}`).toEqual(SCRIPTED_STEPS[clip.id]);
  const { narration } = loadNarration(clip.id);
  const plan = cameraPlan(narration);
  expect(plan.problems, `the camera plan of ${clip.id}`).toEqual([]);
  const regions = FOCUS[clip.id] ?? {};
  const videoDir = join(STAGE, 'video', clip.id);
  const context = await browser.newContext({
    storageState: state,
    viewport: clip.viewport,
    colorScheme: clip.theme,
    timezoneId: 'UTC',
    locale: 'en-US',
    recordVideo: { dir: videoDir, size: clip.viewport },
  });
  await context.addInitScript(
    ({ css, pointer }) => {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = `${css}\n${pointer}\nhtml { overflow: hidden; }`;
        document.head.append(style);
        const ring = document.createElement('div');
        ring.id = 'spur-capture-pointer';
        ring.setAttribute('aria-hidden', 'true');
        document.body.append(ring);
      });
    },
    { css: HIDE_DEV_TOOLS, pointer: POINTER_CSS },
  );
  const page = await context.newPage();
  // The recording starts with the page; line times are measured from here.
  const videoStart = Date.now();
  const lines: LineRecord[] = [];
  let totalMs = 0;
  try {
    await open(page, clip.route);
    await ready(page);
    const poster = `clips/${clip.id}-poster.png`;
    await picture(page, poster);
    // The clip opens on the full screen and holds it (CR-178 section 7).
    await page.waitForTimeout(PACING.openMs);
    for (const [index, line] of narration.lines.entries()) {
      const shot = plan.shots[index];
      const act = steps[line.step];
      const audioMs = audio[line.step];
      if (shot === undefined || act === undefined || audioMs === undefined) {
        throw new Error(`clip ${clip.id} step ${line.step}: no action, camera or audio`);
      }
      const startMs = Date.now() - videoStart;
      const actionStart = Date.now();
      // The step's action starts with its line; the camera moves at the same time, once.
      const [box] = await Promise.all([
        shot.moves ? moveCamera(page, regions[line.focus]) : Promise.resolve(lines.at(-1)?.region),
        act(page),
      ]);
      const actionMs = Date.now() - actionStart;
      lines.push({
        step: line.step,
        focus: line.focus,
        scale: shot.scale,
        ...(box === undefined ? {} : { region: box }),
        moves: shot.moves ? 1 : 0,
        startMs,
        durationMs: audioMs,
      });
      // The next line waits for both the action and the audio, then the line's pause.
      await page.waitForTimeout(
        waitAfterAction({
          audioMs,
          actionMs,
          pauseMs: line.pauseAfterMs ?? 0,
          moves: shot.moves,
        }),
      );
    }
    // It closes on the full screen, held.
    await moveCamera(page, regions[FULL_FRAME]);
    await page.waitForTimeout(PACING.closeMs);
    await expectNoErrorPage(page, clip.id);
    totalMs = Date.now() - videoStart;
  } finally {
    await context.close();
  }
  const video = page.video();
  if (video === null) throw new Error(`the clip ${clip.id} recorded no video`);
  const file = `clips/${clip.id}.raw.webm`;
  await copyFile(await video.path(), join(STAGE, file));
  records.push({
    kind: 'clip',
    id: clip.id,
    file,
    poster: `clips/${clip.id}-poster.png`,
    lines,
    totalMs,
  });
}

test('WP-1002 AC1 AC8 REQ-WEB-020 @landing-shots the feature tour from the starter kit on the local stack', async ({
  browser,
}) => {
  await mkdir(join(STAGE, 'shots'), { recursive: true });
  await mkdir(join(STAGE, 'clips'), { recursive: true });
  // SPEC-Q-1217 (answered): no clock override; the real capture time shows on screen, in UTC.
  const context = await browser.newContext({ timezoneId: 'UTC', locale: 'en-US' });
  const page = await context.newPage();
  await passPresignedRequests(page);
  const records: Record_[] = [];
  let capturedAt = '';

  await test.step('a fresh tenant with an invented name, its admin signed in', async () => {
    const first = await createTenant();
    expect(first.created, `the tenant ${SLUG} is new`).toBe(true);
    // The admin is assigned once the person has signed in (Q-833): sign in, then bootstrap again.
    await signInAs(page, path('/t/{tenant}/'), KIT_ADMIN);
    const second = await createTenant();
    expect(second.adminAssigned, 'the kit admin became the tenant admin').toBe(true);
    await open(page, '/t/{tenant}/');
  });

  await test.step('import the starter kit with preview and apply', async () => {
    await open(page, '/t/{tenant}/admin/bundles');
    const name = 'spur-starter-kit.zip';
    const form = page.getByRole('form', { name: 'Upload a bundle' });
    // The field must hold the bundle when the hydrated form submits, or no upload reaches the API.
    await chooseFile(form.getByLabel('Bundle file'), {
      name,
      mimeType: 'application/zip',
      buffer: await readFile(KIT_ZIP),
    });
    await clickHydrated(form.getByRole('button', { name: 'Upload and preview' }));
    const preview = page.getByRole('region', { name: `Preview of ${name}` });
    await expect(preview).toBeVisible({ timeout: PAGE_TIMEOUT });
    await clickHydrated(preview.getByRole('button', { name: 'Apply this diff' }));
    await expect(page.getByText(/^Import run [0-9a-f-]+ ended OK/)).toBeVisible({
      timeout: RUN_TIMEOUT,
    });
  });

  await test.step('the tenant holds only the kit partners', async () => {
    await open(page, '/t/{tenant}/config/partners');
    const codes = await page.getByRole('table').first().getByRole('row').allInnerTexts();
    const found = codes.slice(1).map((row) => row.split(/\s+/)[0]);
    expect(found.sort()).toEqual(['KIT-HOME', 'KIT-NORTH', 'KIT-SOUTH']);
  });

  await test.step('drop each kit sample file and run each kit route', async () => {
    for (const { folder, name } of await kitSamples()) {
      const inbox = join(KIT_ROOT, folder, 'in');
      await mkdir(inbox, { recursive: true });
      await mkdir(join(KIT_ROOT, folder, 'out'), { recursive: true });
      // Written beside the folder first, so no poll reads half a file.
      const part = join(KIT_ROOT, folder, `.${name}.part`);
      await writeFile(part, await readFile(join(KIT_PACKAGE, 'samples', folder, name)));
      await rename(part, join(inbox, name));
    }
    const samples = await kitSamples();
    for (const [code, folder] of Object.entries(KIT_ROUTES)) {
      await runRoute(page, code, samples.filter((sample) => sample.folder === folder).length);
    }
  });

  await test.step('wait until every expected file is on Outbound', async () => {
    const outputs = await kitOutputs();
    await eventually(
      page,
      path('/t/{tenant}/outbound'),
      async () => {
        for (const file of outputs) await expect(rowOf(page, file)).toBeVisible({ timeout: 5_000 });
      },
      RUN_TIMEOUT,
    );
  });

  await test.step('photograph each shot in both themes', async () => {
    capturedAt = new Date().toISOString();
    if (CLIPS_ONLY) return;
    for (const shot of SHOTS)
      for (const theme of shot.themes) await takeShot(page, shot, theme, records);
  });

  await test.step('record each clip in its own context', async () => {
    // `next dev` compiles a route on its first visit: each start route is opened once before
    // its recording, so the clip does not show the compile.
    for (const clip of CLIPS) {
      await open(page, clip.route);
      await READY[clip.id]?.(page);
    }
    const state = await context.storageState();
    const audio = await voicePlan();
    for (const clip of CLIPS) await recordClip(browser, state, clip, audio[clip.id] ?? {}, records);
  });

  await context.close();
  await writeFile(
    join(STAGE, 'capture.json'),
    `${JSON.stringify({ capturedAt, records }, null, 2)}\n`,
  );
});
