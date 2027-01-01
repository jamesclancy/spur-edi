import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import site from '../src/generated/docs-site.json' with { type: 'json' };

// WP-910 AC4 (REQ-WEB-002, Q-1123): the console serves the built guide under /docs, signed out,
// with the console's security headers, and the pages run no script.
const { GET } = await import('../src/app/docs/[[...path]]/route');
const { docsResponse } = await import('../src/server/docs-site');
const { proxy } = await import('../src/proxy');

const get = (...path: string[]) =>
  GET(new Request(`http://localhost:3000/docs/${path.join('/')}`), {
    params: Promise.resolve({ path: path.length ? path : undefined }),
  });

describe('WP-910 AC4 the guide served under /docs', () => {
  it('WP-910 AC4 a guide page, the stylesheet and the index are served with their types', async () => {
    const page = await get('channels', 'index.html');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await page.text()).toContain('<h1 id="channels">');
    const css = await get('styles.css');
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
    const index = await get('index.json');
    expect(index.headers.get('content-type')).toBe('application/json');
  });

  it('WP-910 AC4 /docs and a folder redirect to their index page, so relative links resolve', async () => {
    const root = await get();
    expect(root.status).toBe(308);
    expect(root.headers.get('location')).toBe('/docs/index.html');
    const folder = await get('channels');
    expect(folder.headers.get('location')).toBe('/docs/channels/index.html');
  });

  it('WP-910 AC4 an unknown or escaping path is 404 and reads nothing else', async () => {
    expect((await get('nope.html')).status).toBe(404);
    expect((await get('..', 'package.json')).status).toBe(404);
    const files = { 'a.html': '<p>a</p>' };
    expect(docsResponse(['..', 'a.html'], files).status).toBe(404);
    expect(docsResponse(['a.txt'], { 'a.txt': 'x' }).status).toBe(404);
  });

  it('WP-910 AC4 REQ-WEB-002 no served page has a script, an inline style or an event handler', () => {
    const pages = Object.entries(site.files).filter(([name]) => name.endsWith('.html'));
    expect(pages.length).toBeGreaterThan(10);
    for (const [name, html] of pages) {
      expect(html, name).not.toMatch(/<script\b/i);
      expect(html, name).not.toMatch(/<style\b/i);
      expect(html, name).not.toMatch(/\sstyle=/i);
      expect(html, name).not.toMatch(/\son[a-z]+=/i);
      // Nothing loads from another origin; links out are navigation only.
      expect(html, name).not.toMatch(/\ssrc="(?:https?:)?\/\//i);
      expect(html, name).not.toMatch(/<link[^>]+href="(?:https?:)?\/\//i);
    }
  });

  it('WP-910 AC4 REQ-WEB-002 proxy.ts lets /docs through signed out with the console security headers', async () => {
    for (const path of ['/docs', '/docs/index.html', '/docs/reference/errors.html']) {
      const res = await proxy(new NextRequest(new URL(path, 'http://localhost:3000')));
      expect(res.headers.get('x-middleware-next'), path).toBe('1');
      expect(res.headers.get('location'), path).toBeNull();
      expect(res.headers.get('content-security-policy'), path).toMatch(/default-src 'self'/);
      expect(res.headers.get('content-security-policy'), path).toMatch(/frame-ancestors 'none'/);
      expect(res.headers.get('content-security-policy'), path).toMatch(/script-src 'none'(;|$)/);
      expect(res.headers.get('content-security-policy'), path).not.toMatch(/nonce-/);
      expect(res.headers.get('x-frame-options'), path).toBe('DENY');
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
    }
    // A look-alike path is not public.
    const res = await proxy(new NextRequest(new URL('/t/acme/docs', 'http://localhost:3000')));
    expect(res.status).toBe(307);
    // Console pages keep their nonce-signed scripts.
    const signIn = await proxy(new NextRequest(new URL('/sign-in', 'http://localhost:3000')));
    expect(signIn.headers.get('content-security-policy')).toMatch(/script-src 'self' 'nonce-/);
  });
});
