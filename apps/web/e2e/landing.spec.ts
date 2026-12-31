// The public landing page (WP-1001 AC5, REQ-WEB-007, Q-1161): builds the guide and the landing page
// with tools/docs-site, serves them from a local static server with no console, API or stack, and
// checks axe in light and dark, keyboard reach and focus, the skip link and reduced motion. Besides
// the real page (docs/landing), it builds the docs-site fixture that holds an image pair, a clip and
// the diagram, since the placeholder page has none yet.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { axeAnalyze } from './helpers.ts';

const docsSite = fileURLToPath(new URL('../../../tools/docs-site/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
};

let root = '';
let server: Server;
let origin = '';

/** Serves `dir/<path>` for `/<path>`, with a policy that blocks anything not from this origin. */
function serve(dir: string): Promise<Server> {
  const srv = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname));
    let file = join(dir, path);
    if (!file.startsWith(dir)) return void res.writeHead(403).end();
    try {
      if (statSync(file).isDirectory()) file = join(file, 'index.html');
      const body = readFileSync(file);
      res.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': "default-src 'self'",
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'landing-e2e-'));
  const node = process.execPath;
  execFileSync(node, [join(docsSite, 'src/cli/build.ts'), '--out', join(root, 'docs')]);
  const index = join(root, 'docs/index.json');
  const landing = join(docsSite, 'src/cli/landing.ts');
  execFileSync(node, [landing, '--index', index, '--out', join(root, 'welcome')]);
  execFileSync(node, [
    landing,
    '--source',
    join(docsSite, 'test/fixtures/landing/full'),
    '--index',
    index,
    '--out',
    join(root, 'fixture'),
  ]);
  server = await serve(root);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no server address');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

const TARGETS = 'a[href]:not(video a), video[controls]';

const PAGES = [
  ['the landing page', '/welcome/'],
  ['the fixture with an image, a clip and the diagram', '/fixture/'],
] as const;

/** Opens the page and fails on any request that leaves the page's origin. */
async function open(page: Page, path: string): Promise<string[]> {
  const outside: string[] = [];
  page.on('request', (request) => {
    if (!request.url().startsWith(origin)) outside.push(request.url());
  });
  const violations: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && /Content Security Policy/i.test(message.text())) {
      violations.push(message.text());
    }
  });
  await page.goto(`${origin}${path}`);
  return [...outside, ...violations];
}

for (const [name, path] of PAGES) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`REQ-WEB-007 WP-1001 AC5 ${name} has no WCAG 2.2 AA axe violation in the ${colorScheme} scheme`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme });
      const problems = await open(page, path);
      const result = await axeAnalyze(page);
      expect(
        result.violations.map(
          (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
        ),
      ).toEqual([]);
      expect(problems).toEqual([]);
    });
  }

  test(`REQ-WEB-007 WP-1001 AC5 ${name}: every link and clip control is reached by Tab with visible focus`, async ({
    page,
  }) => {
    await open(page, path);
    // The fallback link inside a video shows only where video is unsupported, so it is not a stop.
    const targets = await page.locator(TARGETS).count();
    expect(targets).toBeGreaterThan(0);
    const reached = new Set<string>();
    for (let i = 0; i < targets * 8 + 10 && reached.size < targets; i += 1) {
      await page.keyboard.press('Tab');
      const focus = await page.evaluate((selector) => {
        const el = document.activeElement;
        if (el === null || el === document.body) return undefined;
        const all = [...document.querySelectorAll(selector)];
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        return {
          index: all.indexOf(el),
          tag: el.tagName.toLowerCase(),
          outline: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0,
          onScreen: box.right > 0 && box.bottom > 0 && box.width > 0 && box.height > 0,
        };
      }, TARGETS);
      if (focus === undefined || focus.index === -1) continue;
      expect(focus.onScreen, `target ${focus.index} is on screen when focused`).toBe(true);
      expect(focus.outline, `${focus.tag} ${focus.index} shows a focus outline`).toBe(true);
      reached.add(String(focus.index));
    }
    expect(reached.size).toBe(targets);
  });

  test(`REQ-WEB-007 WP-1001 AC5 ${name}: the skip link is first and moves focus to main`, async ({
    page,
  }) => {
    await open(page, path);
    await page.keyboard.press('Tab');
    const skip = page.locator('a.skip-link');
    await expect(skip).toBeFocused();
    const box = await skip.boundingBox();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    await page.keyboard.press('Enter');
    await expect(page.locator('main#main')).toBeFocused();
  });
}

test('Q-1161 WP-1001 AC5 with reduced motion each clip shows its poster and no video is visible', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, '/fixture/');
  const videos = page.locator('video');
  expect(await videos.count()).toBeGreaterThan(0);
  for (const video of await videos.all()) await expect(video).toBeHidden();
  const posters = page.locator('img.clip-poster');
  expect(await posters.count()).toBe(await videos.count());
  for (const poster of await posters.all()) {
    await poster.scrollIntoViewIfNeeded();
    await expect(poster).toBeVisible();
  }
});

test('Q-1161 WP-1001 AC5 without reduced motion each clip shows its video and hides the poster copy', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await open(page, '/fixture/');
  for (const video of await page.locator('video').all()) await expect(video).toBeVisible();
  for (const poster of await page.locator('img.clip-poster').all())
    await expect(poster).toBeHidden();
});
