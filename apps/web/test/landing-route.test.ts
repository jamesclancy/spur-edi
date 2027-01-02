import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { afterAll, describe, expect, it } from 'vitest';
import site from '../src/generated/landing-site.json' with { type: 'json' };

// WP-1004 (REQ-WEB-018, REQ-WEB-002, REQ-WEB-020, Q-1160, Q-1161): the console serves the built
// landing page under /welcome, signed out, with the console's security headers and no script. Clips
// answer as video/webm with byte ranges.
const { GET } = await import('../src/app/welcome/[[...path]]/route');
const { decodeLandingFiles, landingResponse } = await import('../src/server/landing-site');
const { proxy } = await import('../src/proxy');

// The builders live in tools/docs-site and run with its own dependencies; a computed specifier
// keeps tsc from type-checking them with the console's settings.
interface PageIndexEntry {
  path: string;
  source: string;
  title: string;
  anchors: string[];
}
interface LandingBuild {
  files: Map<string, Buffer>;
  problems: string[];
}
const docsSite = new URL('../../../tools/docs-site/', import.meta.url);
const { buildSite } = (await import(new URL('src/site.ts', docsSite).href)) as {
  buildSite(dir: string): { index: { pages: PageIndexEntry[] }; problems: string[] };
};
const { buildLanding, writeLanding } = (await import(
  new URL('src/landing/build.ts', docsSite).href
)) as {
  buildLanding(dir: string, pages: readonly PageIndexEntry[]): LandingBuild;
  writeLanding(build: LandingBuild, out: string): void;
};
const root = fileURLToPath(new URL('../../../', import.meta.url));
const guide = buildSite(join(root, 'docs/guide'));

const get = (path: string[], headers: Record<string, string> = {}) =>
  GET(new Request(`http://localhost:3000/welcome/${path.join('/')}`, { headers }), {
    params: Promise.resolve({ path: path.length ? path : undefined }),
  });

const bytes = async (res: Response) => Buffer.from(await res.arrayBuffer());

const out = mkdtempSync(join(tmpdir(), 'landing-route-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** Every file under `dir`, by forward-slash path. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

describe('WP-1004 the landing page served under /welcome', () => {
  it('WP-1004 AC1 AC8 the console serves the files the landing build writes, byte for byte', async () => {
    expect(guide.problems).toEqual([]);
    const build = buildLanding(join(root, 'docs/landing'), guide.index.pages);
    expect(build.problems).toEqual([]);
    writeLanding(build, out);
    // The build's own file list is build output, not a page asset, so it is not served. WP-1006:
    // nor are the clips, which are served as static files from public/ (Q-1259).
    const served = listFiles(out).filter(
      (name) => name !== 'manifest.json' && !name.endsWith('.webm'),
    );
    expect(Object.keys(site.files).sort()).toEqual(served);
    for (const name of served) {
      const res = await get(name.split('/'));
      expect(res.status, name).toBe(200);
      expect((await bytes(res)).equals(readFileSync(join(out, name))), name).toBe(true);
    }
    expect((await get(['manifest.json'])).status).toBe(404);
  });

  it('REQ-WEB-020 WP-1006 AC9 Q-1259 the generated landing-site.json holds no WebM; the clips are in public/', () => {
    expect(Object.keys(site.files).filter((name) => name.endsWith('.webm'))).toEqual([]);
    const build = buildLanding(join(root, 'docs/landing'), guide.index.pages);
    const clips = [...build.files.keys()].filter((name) => name.endsWith('.webm')).sort();
    expect(clips.length).toBeGreaterThan(0);
    for (const name of clips)
      expect(name).toMatch(/^assets\/clips\/[a-z0-9-]+\.[0-9a-f]{12}\.webm$/);
    const copied = listFiles(join(root, 'apps/web/public/welcome')).map((name) => name);
    expect(copied).toEqual(clips);
  });

  it('WP-1004 AC2 the page, stylesheet and diagram are served with their types', async () => {
    const page = await get(['index.html']);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('set-cookie')).toBeNull();
    expect(await page.text()).toContain('<h1>');
    expect((await get(['styles.css'])).headers.get('content-type')).toBe('text/css; charset=utf-8');
    const svg = await get(['assets', 'how-it-works.svg']);
    expect(svg.headers.get('content-type')).toBe('image/svg+xml');
  });

  it('WP-1004 AC2 /welcome redirects to its index page, so the relative links resolve', async () => {
    const res = await get([]);
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('/welcome/index.html');
    // A folder without an index page is not found.
    expect((await get(['assets'])).status).toBe(404);
  });

  it('WP-1004 AC2 an unknown or escaping path is 404, and no path redirects elsewhere', async () => {
    expect((await get(['nope.html'])).status).toBe(404);
    expect((await get(['..', 'docs', 'index.html'])).status).toBe(404);
    const files = decodeLandingFiles({ 'index.html': Buffer.from('<p>a</p>').toString('base64') });
    for (const segments of [
      ['..', 'index.html'],
      ['.', 'index.html'],
      ['', 'evil.example'],
    ]) {
      const res = landingResponse(segments, files, null);
      expect(res.status, segments.join('/')).toBe(404);
      expect(res.headers.get('location')).toBeNull();
    }
    // A type the page never uses is not served.
    expect(landingResponse(['a.txt'], decodeLandingFiles({ 'a.txt': 'eA==' }), null).status).toBe(
      404,
    );
  });

  it('WP-1004 AC4 REQ-WEB-018 the served page has no script, inline style or handler and loads nothing from elsewhere', async () => {
    const html = await (await get(['index.html'])).text();
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\s(?:src|poster|srcset)="(?:https?:)?\/\//i);
    expect(html).not.toMatch(/<link[^>]+href="(?:https?:)?\/\//i);
    expect(html).not.toMatch(/\sautoplay\b/i);
  });
});

describe('WP-1004 AC7 clips are video/webm with byte ranges', () => {
  // The real page has no clip set yet, so the docs-site fixture's clip stands in.
  const fixture = buildLanding(join(root, 'tools/docs-site/test/fixtures/landing/full'), [
    ...guide.index.pages,
  ]);
  const files = decodeLandingFiles(
    Object.fromEntries([...fixture.files].map(([name, b]) => [name, b.toString('base64')])),
  );
  // Q-1259: the build writes the clip under a content-hashed name.
  const clipName =
    [...fixture.files.keys()].find((name) =>
      /^assets\/route-clip\.[0-9a-f]{12}\.webm$/.test(name),
    ) ?? 'assets/route-clip.webm';
  const clip = fixture.files.get(clipName) ?? Buffer.alloc(0);
  const size = clip.length;
  const ask = (range: string | null) => landingResponse(clipName.split('/'), files, range);

  it('WP-1004 AC7 Q-1161 a whole clip answers 200 as video/webm and offers ranges', async () => {
    expect(fixture.problems).toEqual([]);
    expect(size).toBeGreaterThan(100);
    const res = ask(null);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/webm');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe(String(size));
    expect((await bytes(res)).equals(clip)).toBe(true);
  });

  it('WP-1004 AC7 Q-1161 a range request answers 206 with exactly those bytes', async () => {
    const first = ask('bytes=0-9');
    expect(first.status).toBe(206);
    expect(first.headers.get('content-type')).toBe('video/webm');
    expect(first.headers.get('content-range')).toBe(`bytes 0-9/${size}`);
    expect(first.headers.get('content-length')).toBe('10');
    expect((await bytes(first)).equals(clip.subarray(0, 10))).toBe(true);
    const open = ask('bytes=20-');
    expect(open.headers.get('content-range')).toBe(`bytes 20-${size - 1}/${size}`);
    expect((await bytes(open)).equals(clip.subarray(20))).toBe(true);
    const suffix = ask('bytes=-5');
    expect(suffix.headers.get('content-range')).toBe(`bytes ${size - 5}-${size - 1}/${size}`);
    expect((await bytes(suffix)).equals(clip.subarray(size - 5))).toBe(true);
    // An end past the file is cut to the file; a suffix longer than the file is the whole file.
    expect(ask(`bytes=10-${size + 50}`).headers.get('content-range')).toBe(
      `bytes 10-${size - 1}/${size}`,
    );
    expect(ask(`bytes=-${size + 50}`).headers.get('content-range')).toBe(
      `bytes 0-${size - 1}/${size}`,
    );
  });

  it('WP-1004 AC7 an unsatisfiable range is 416; a malformed or multiple range gets the whole clip', async () => {
    for (const range of [`bytes=${size}-`, 'bytes=-0']) {
      const res = ask(range);
      expect(res.status, range).toBe(416);
      expect(res.headers.get('content-range'), range).toBe(`bytes */${size}`);
    }
    for (const range of ['bytes=5-2', 'bytes=-', 'items=0-1', 'bytes=0-1,4-5', 'bytes=x-1']) {
      const res = ask(range);
      expect(res.status, range).toBe(200);
      expect(res.headers.get('content-length'), range).toBe(String(size));
    }
  });

  it('WP-1004 AC7 the route passes the Range header on', async () => {
    const res = await get(['styles.css'], { range: 'bytes=0-3' });
    // Only clips are served in ranges; a stylesheet comes whole.
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBeNull();
  });

  it('WP-1004 AC7 the fixture poster and stills are image/png', () => {
    expect(
      landingResponse(['assets', 'route-poster.png'], files, null).headers.get('content-type'),
    ).toBe('image/png');
  });
});

describe('WP-1004 AC2 proxy.ts and /welcome', () => {
  it('WP-1004 AC2 REQ-WEB-002 /welcome is public, with the console security headers, no script and no cookie', async () => {
    for (const path of ['/welcome', '/welcome/index.html', '/welcome/assets/how-it-works.svg']) {
      const res = await proxy(new NextRequest(new URL(path, 'http://localhost:3000')));
      expect(res.headers.get('x-middleware-next'), path).toBe('1');
      expect(res.headers.get('location'), path).toBeNull();
      expect(res.headers.get('set-cookie'), path).toBeNull();
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp, path).toMatch(/default-src 'self'/);
      expect(csp, path).toMatch(/frame-ancestors 'none'/);
      expect(csp, path).toMatch(/script-src 'none'(;|$)/);
      expect(csp, path).not.toMatch(/nonce-/);
      expect(csp, path).not.toMatch(/media-src/);
      expect(res.headers.get('x-frame-options'), path).toBe('DENY');
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
    }
  });

  it('WP-1004 AC2 REQ-WEB-002 Q-1160 / and tenant paths still send a signed-out visitor to sign-in', async () => {
    for (const path of ['/', '/t/acme', '/t/acme/welcome', '/invite/abc']) {
      const res = await proxy(new NextRequest(new URL(path, 'http://localhost:3000')));
      expect(res.status, path).toBe(307);
      expect(res.headers.get('location'), path).toMatch(/\/sign-in\?returnTo=/);
    }
    // A look-alike of the public path is not the landing page's policy.
    const other = await proxy(new NextRequest(new URL('/welcomes', 'http://localhost:3000')));
    expect(other.headers.get('content-security-policy')).toMatch(/script-src 'self' 'nonce-/);
  });
});
