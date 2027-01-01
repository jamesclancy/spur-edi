import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { expect, type Page, type Response, test } from '@playwright/test';
import site from '../src/generated/landing-site.json' with { type: 'json' };
import { axeAnalyze, watchCspViolations } from './helpers.ts';

// WP-1004 (REQ-WEB-018, REQ-WEB-002, REQ-WEB-007, REQ-WEB-019, REQ-WEB-020, Q-1160, Q-1161,
// Q-1162): the landing page the console serves under /welcome, signed out, beside the guide under
// /docs. WP-1006 (CR-178, Q-1259): the clips are narrated and captioned, and served as static files. The clip checks run over every clip the served page has, and the docs-site fixture's clip
// is checked by landing.spec.ts.

const PAGE = '/welcome/index.html';
const FILES: Readonly<Record<string, string>> = site.files;
const assets = new URL('../../../docs/landing/assets/', import.meta.url);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// SPEC-Q-1162: the size budget per theme; the clip limits as CR-178 changed them (WP-1006).
const PAGE_BUDGET = 2 * 1024 * 1024;
const CLIPS_BUDGET = 18_000_000;
const CLIP_BUDGET = 6_000_000;

interface Load {
  outside: string[];
  violations: string[];
  responses: Response[];
}

/** Records every request that leaves the console's origin, every response and CSP violation. */
async function watch(page: Page, origin: string): Promise<Load> {
  const load: Load = { outside: [], violations: await watchCspViolations(page), responses: [] };
  page.on('request', (request) => {
    if (!request.url().startsWith(`${origin}/`)) load.outside.push(request.url());
  });
  page.on('response', (response) => load.responses.push(response));
  return load;
}

const originOf = (baseURL: string | undefined) => new URL(baseURL ?? '').origin;

/** The SHA-256 the WP-1002 manifest records for each generated image, clip and poster. */
function shotHashes(): Map<string, string> {
  const file = new URL('shots/manifest.json', assets);
  const hashes = new Map<string, string>();
  if (!existsSync(file)) return hashes;
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
    images: { file: string; sha256: string }[];
    clips: {
      file: string;
      sha256: string;
      poster: { file: string; sha256: string };
      captions?: { file: string; sha256: string };
    }[];
  };
  for (const entry of manifest.images) hashes.set(entry.file, entry.sha256);
  for (const entry of manifest.clips) {
    hashes.set(entry.file, entry.sha256);
    hashes.set(entry.poster.file, entry.poster.sha256);
    if (entry.captions) hashes.set(entry.captions.file, entry.captions.sha256);
  }
  return hashes;
}

test('WP-1004 AC2 AC4 REQ-WEB-018 Q-1160 /welcome loads signed out with the security headers, no script, no cookie and nothing from elsewhere', async ({
  page,
  baseURL,
}) => {
  const origin = originOf(baseURL);
  const load = await watch(page, origin);
  const response = await page.goto('/welcome');
  expect(response?.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe(PAGE);
  const headers = response?.headers() ?? {};
  expect(headers['content-security-policy']).toMatch(/default-src 'self'/);
  expect(headers['content-security-policy']).toMatch(/script-src 'none'/);
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['set-cookie']).toBeUndefined();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await page.locator('script').count()).toBe(0);
  await page.waitForLoadState('networkidle');
  for (const res of load.responses) {
    expect(res.headers()['set-cookie'], res.url()).toBeUndefined();
  }
  expect(await page.context().cookies()).toEqual([]);
  expect(load.outside).toEqual([]);
  expect(load.violations).toEqual([]);
});

test('WP-1004 AC2 REQ-WEB-002 / and tenant paths still send a signed-out visitor to sign-in', async ({
  page,
}) => {
  for (const path of ['/', '/t/acme/runs']) {
    await page.goto(path);
    expect(new URL(page.url()).pathname, path).toBe('/sign-in');
  }
});

test('WP-1004 AC8 the served page is the built page, byte for byte', async ({ request }) => {
  const res = await request.get(PAGE);
  expect(res.status()).toBe(200);
  expect((await res.body()).equals(Buffer.from(FILES['index.html'] ?? '', 'base64'))).toBe(true);
});

test('WP-1004 AC3 REQ-WEB-019 every guide link on the page opens a guide page under /docs with its anchor', async ({
  page,
  request,
  baseURL,
}) => {
  const origin = originOf(baseURL);
  await page.goto(PAGE);
  const hrefs = await page
    .locator('a[href]')
    .evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href));
  const guide = [...new Set(hrefs)].filter((href) => href.startsWith(`${origin}/docs/`));
  // The header's guide home link and the get-started links at least.
  expect(guide.length).toBeGreaterThanOrEqual(4);
  for (const href of guide) {
    const url = new URL(href);
    const res = await request.get(url.pathname);
    expect(res.status(), href).toBe(200);
    if (url.hash !== '') {
      const id = decodeURIComponent(url.hash.slice(1));
      expect(await res.text(), href).toContain(`id="${id}"`);
    }
  }
  // In-page links reach their part.
  for (const href of hrefs.filter((h) => h.startsWith(`${origin}${PAGE}#`))) {
    const id = decodeURIComponent(new URL(href).hash.slice(1));
    expect(await page.locator(`[id="${id}"]`).count(), href).toBe(1);
  }
  // Each get-started link opens its guide page.
  const getStarted = page.locator('section[aria-labelledby="get-started"] a[href]');
  expect(await getStarted.count()).toBeGreaterThan(0);
  for (const href of await getStarted.evaluateAll((l) =>
    l.map((a) => (a as HTMLAnchorElement).href),
  )) {
    await page.goto(href);
    expect(new URL(page.url()).pathname, href).toMatch(/^\/docs\/.+\.html$/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const hash = new URL(href).hash;
    if (hash !== '') {
      await expect(page.locator(`[id="${decodeURIComponent(hash.slice(1))}"]`)).toHaveCount(1);
    }
  }
});

test('WP-1004 AC3 REQ-WEB-019 the sign-in page and the guide home link to the landing page', async ({
  page,
}) => {
  await page.goto('/sign-in');
  await page.getByRole('link', { name: 'What Spur is for' }).click();
  await page.waitForURL((url) => url.pathname === PAGE);
  await page.goto('/docs/index.html');
  await page.getByRole('main').getByRole('link', { name: 'what Spur is for' }).click();
  await page.waitForURL((url) => url.pathname === PAGE);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`WP-1004 AC5 REQ-WEB-007 the landing page has no WCAG 2.2 AA axe violation in the ${colorScheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto(PAGE);
    const result = await axeAnalyze(page);
    expect(
      result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    ).toEqual([]);
  });

  test(`WP-1004 AC6 AC7 Q-1162 REQ-WEB-020 page load in the ${colorScheme} theme stays in budget, loads no clip and serves manifest bytes`, async ({
    page,
    baseURL,
  }) => {
    await page.emulateMedia({ colorScheme });
    const load = await watch(page, originOf(baseURL));
    await page.goto(PAGE);
    await page.waitForLoadState('networkidle');
    // Lazy images below the fold load as the visitor scrolls; count them too.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForLoadState('networkidle');
    let total = 0;
    const hashes = shotHashes();
    for (const res of load.responses) {
      const path = new URL(res.url()).pathname;
      expect(path, 'no clip bytes on page load').not.toMatch(/\.webm$/);
      const body = await res.body();
      total += body.length;
      const asset = /^\/welcome\/assets\/(.+)$/.exec(path)?.[1];
      if (asset === undefined) continue;
      // Every image, poster and clip is the committed file, and a generated one matches the manifest.
      expect(sha256(body), path).toBe(sha256(readFileSync(new URL(asset, assets))));
      if (/^(?:shots|clips)\//.test(asset)) expect(hashes.get(asset), path).toBe(sha256(body));
    }
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(PAGE_BUDGET);
  });
}

test('WP-1006 AC8 REQ-WEB-020 clips never autoplay, load only when started, play with sound and show their captions', async ({
  page,
}) => {
  const clipBytes = new Map<string, number>();
  page.on('response', (res) => {
    const path = new URL(res.url()).pathname;
    if (!path.endsWith('.webm')) return;
    const length = Number(res.headers()['content-length'] ?? 0);
    clipBytes.set(path, (clipBytes.get(path) ?? 0) + length);
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(PAGE);
  const videos = page.locator('video');
  const count = await videos.count();
  for (let i = 0; i < count; i += 1) {
    const video = videos.nth(i);
    expect(await video.getAttribute('autoplay')).toBeNull();
    expect(await video.getAttribute('loop')).toBeNull();
    expect(await video.getAttribute('muted')).toBeNull();
    expect(await video.getAttribute('preload')).toBe('none');
    expect(await video.evaluate((v) => (v as HTMLVideoElement).muted)).toBe(false);
    expect(await video.evaluate((v) => (v as HTMLVideoElement).paused)).toBe(true);
    await expect(video.locator('track[kind="captions"][srclang="en"][default]')).toHaveCount(1);
  }
  await page.waitForLoadState('networkidle');
  expect([...clipBytes.keys()]).toEqual([]);
  for (let i = 0; i < count; i += 1) {
    const video = videos.nth(i);
    await video.scrollIntoViewIfNeeded();
    await video.evaluate((v) => (v as HTMLVideoElement).play());
    await expect.poll(() => video.evaluate((v) => (v as HTMLVideoElement).readyState)).toBe(4);
    expect(await video.evaluate((v) => (v as HTMLVideoElement).muted)).toBe(false);
    // The caption track is showing, with the narration's cues.
    await expect
      .poll(() =>
        video.evaluate((v) => {
          const track = (v as HTMLVideoElement).textTracks[0];
          return track === undefined ? 'none' : `${track.mode} ${track.cues?.length ?? 0}`;
        }),
      )
      .toMatch(/^showing [1-9]\d*$/);
  }
  let total = 0;
  for (const [path, bytes] of clipBytes) {
    expect(path).toMatch(/^\/welcome\/assets\/clips\/[a-z0-9-]+\.[0-9a-f]{12}\.webm$/);
    expect(bytes, path).toBeLessThan(CLIP_BUDGET);
    total += bytes;
  }
  expect(total).toBeLessThan(CLIPS_BUDGET);
});

test('WP-1006 AC9 Q-1259 a clip is a static file: video/webm, byte ranges and the security headers, signed out', async ({
  page,
  request,
}) => {
  await page.goto(PAGE);
  const sources = await page
    .locator('video source, video[src]')
    .evaluateAll((els) =>
      els.map((el) => new URL(el.getAttribute('src') ?? '', document.baseURI).pathname),
    );
  expect(sources.length).toBeGreaterThan(0);
  for (const path of sources) {
    expect(path).toMatch(/^\/welcome\/assets\/clips\/[a-z0-9-]+\.[0-9a-f]{12}\.webm$/);
    const whole = await request.get(path);
    expect(whole.status(), path).toBe(200);
    const headers = whole.headers();
    expect(headers['content-type'], path).toMatch(/^video\/webm/);
    expect(headers['accept-ranges'], path).toBe('bytes');
    expect(headers['x-frame-options'], path).toBe('DENY');
    expect(headers['x-content-type-options'], path).toBe('nosniff');
    expect(headers['content-security-policy'], path).toMatch(/default-src 'self'/);
    expect(headers['set-cookie'], path).toBeUndefined();
    const part = await request.get(path, { headers: { range: 'bytes=0-9' } });
    expect(part.status(), path).toBe(206);
    expect((await part.body()).equals((await whole.body()).subarray(0, 10)), path).toBe(true);
  }
});

test('WP-1004 AC5 WP-1006 AC8 Q-1161 with reduced motion each clip shows its poster, steps and transcript and no video is visible', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(PAGE);
  const videos = page.locator('video');
  for (const video of await videos.all()) await expect(video).toBeHidden();
  const posters = page.locator('img.clip-poster');
  expect(await posters.count()).toBe(await videos.count());
  for (const poster of await posters.all()) {
    await poster.scrollIntoViewIfNeeded();
    await expect(poster).toBeVisible();
  }
  const transcripts = page.locator('details.clip-transcript');
  expect(await transcripts.count()).toBe(await videos.count());
  for (const transcript of await transcripts.all()) {
    await transcript.locator('summary').click();
    await expect(transcript.locator('p').first()).toBeVisible();
  }
});

const TARGETS = 'a[href]:not(video a), video[controls], details.clip-transcript > summary';

test('WP-1004 AC5 WP-1006 AC8 REQ-WEB-007 the skip link is first, moves focus to main, and Tab reaches every link, clip control and transcript with visible focus', async ({
  page,
}) => {
  await page.goto(PAGE);
  await page.keyboard.press('Tab');
  const skip = page.locator('a.skip-link');
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main#main')).toBeFocused();

  await page.goto(PAGE);
  const targets = await page.locator(TARGETS).count();
  expect(targets).toBeGreaterThan(0);
  const reached = new Set<number>();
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
        outline: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0,
        onScreen: box.right > 0 && box.bottom > 0 && box.width > 0 && box.height > 0,
      };
    }, TARGETS);
    if (focus === undefined || focus.index === -1) continue;
    expect(focus.onScreen, `target ${focus.index} is on screen when focused`).toBe(true);
    expect(focus.outline, `target ${focus.index} shows a focus outline`).toBe(true);
    reached.add(focus.index);
  }
  expect(reached.size).toBe(targets);
});
