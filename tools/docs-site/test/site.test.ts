import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { navPages, parseNav } from '../src/nav.ts';
import { buildSite, writeSite } from '../src/site.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli/build.ts', import.meta.url));
const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-site-'));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const readTree = (dir: string): Map<string, Buffer> =>
  new Map(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file.slice(dir.length + 1), readFileSync(file)]),
  );

describe('the real guide', () => {
  const build = buildSite(guideDir);
  const htmlPages = [...build.files].filter(([path]) => path.endsWith('.html'));

  it('WP-901 AC1 renders every page in nav.yaml with no problems', () => {
    expect(build.problems).toEqual([]);
    const { nav } = parseNav(readFileSync(join(guideDir, 'nav.yaml'), 'utf8'));
    expect(nav).toBeDefined();
    const expected = navPages(nav ?? { title: '', home: '', sections: [] })
      .filter((p) => !build.planned.includes(p))
      .map((p) => p.replace(/\.md$/, '.html'));
    expect(htmlPages.map(([path]) => path)).toEqual(expected);
  });

  it('WP-901 AC1 two builds of the same commit are byte-identical (CLI, written to disk)', () => {
    const first = tempDir();
    const second = tempDir();
    execFileSync(process.execPath, [cli, '--guide', guideDir, '--out', first]);
    execFileSync(process.execPath, [cli, '--guide', guideDir, '--out', second]);
    const a = readTree(first);
    const b = readTree(second);
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [path, bytes] of a)
      expect(bytes.equals(b.get(path) ?? Buffer.alloc(0)), path).toBe(true);
    expect(a.has('index.json')).toBe(true);
    expect(a.has('styles.css')).toBe(true);
  });

  it('WP-901 AC5 every page has lang, one h1, a skip link, a main landmark and no external asset', () => {
    expect(htmlPages.length).toBeGreaterThan(0);
    for (const [path, html] of htmlPages) {
      expect(html, path).toMatch(/<html lang="en">/);
      expect(html.match(/<h1[\s>]/g)?.length, path).toBe(1);
      expect(html, path).toMatch(/<a class="skip-link" href="#main">/);
      expect(html, path).toMatch(/<main id="main"/);
      expect(html, path).not.toMatch(/<script/i);
      const assets = [...html.matchAll(/<(?:link|script|img)\b[^>]*>/gi)].map((m) => m[0]);
      for (const tag of assets) expect(tag, path).not.toMatch(/(?:href|src)="(?:[a-z]+:|\/\/)/i);
    }
  });

  it('WP-901 AC6 index.json lists every page path and its heading anchors', () => {
    const index = JSON.parse(build.files.get('index.json') ?? '{}') as {
      pages: { path: string; anchors: string[] }[];
    };
    expect(index.pages.map((p) => p.path)).toEqual(htmlPages.map(([path]) => path));
    for (const page of index.pages) {
      const html = (build.files.get(page.path) ?? '').split('<main')[1] ?? '';
      const ids = [...html.matchAll(/<(?:h[1-6]|span) id="([^"]+)"/g)].map((m) => m[1]);
      expect(page.anchors, page.path).toEqual(ids);
      expect(page.anchors.length, page.path).toBeGreaterThan(0);
    }
  });

  it('WP-901 deliverable 7 nav.yaml has the planned P9 sections; WP-901b placeholders are marked planned', () => {
    const { nav } = parseNav(readFileSync(join(guideDir, 'nav.yaml'), 'utf8'));
    expect(nav?.sections.map((s) => s.title)).toEqual([
      'Concepts',
      'Getting started',
      'Channels',
      'Envelopes and acknowledgements',
      'Mappings',
      'Grammars',
      'Promotion and onboarding',
      'Starter kit',
      'Administration',
      'Integration',
      'Reference',
    ]);
    for (const page of nav?.sections.flatMap((s) => s.pages) ?? []) {
      const text = readFileSync(join(guideDir, page), 'utf8');
      if (/not written yet/.test(text)) expect(text, page).toMatch(/^---\nstatus: planned\n---\n/);
    }
  });
});

describe('fixtures', () => {
  it('WP-901 AC2 a broken relative link fails the build with file, line and target', () => {
    const build = buildSite(fixture('broken-link'));
    expect(build.problems).toEqual([
      'index.md:5: broken link "missing.md": no guide page missing.md',
    ]);
  });

  it('WP-901 AC2 a missing anchor fails the build with file, line and target', () => {
    const build = buildSite(fixture('missing-anchor'));
    expect(build.problems).toEqual([
      'index.md:5: broken link "other.md#no-such-heading": no heading with anchor #no-such-heading in other.md',
    ]);
  });

  it('WP-901 AC2 the CLI exits non-zero, prints the problem and writes nothing', () => {
    const out = join(tempDir(), 'dist');
    let stderr = '';
    try {
      execFileSync(process.execPath, [cli, '--guide', fixture('broken-link'), '--out', out], {
        stdio: 'pipe',
      });
    } catch (error) {
      stderr = String((error as { stderr: Buffer }).stderr);
    }
    expect(stderr).toContain('index.md:5: broken link "missing.md"');
    expect(() => readdirSync(out)).toThrow();
  });

  it('WP-901 AC3 script, onerror and javascript: links never reach the HTML as markup', () => {
    const build = buildSite(fixture('unsafe'));
    expect(build.problems).toEqual([]);
    const html = build.files.get('index.html') ?? '';
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<div onerror/i);
    expect(html).not.toMatch(/href="(?:javascript|data|java)/i);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('onerror=&quot;alert(1)&quot;');
    expect(html).toContain('click');
    expect(build.droppedLinks.map((l) => l.target)).toEqual([
      'javascript:alert(3)',
      'JavaScript:alert(4)',
      'data:text/html,hi',
    ]);
  });

  it('WP-901 deliverable 3 a page missing from nav.yaml fails the build', () => {
    expect(buildSite(fixture('nav-orphan')).problems).toEqual([
      'stray.md: page is not in nav.yaml',
    ]);
  });

  it('WP-901 deliverable 3 a nav entry without a page fails the build', () => {
    expect(buildSite(fixture('nav-missing')).problems).toEqual(['nav.yaml: other.md has no page']);
  });

  it('WP-901 deliverable 3 a guide without nav.yaml fails the build', () => {
    expect(buildSite(tempDir()).problems).toEqual(['nav.yaml: missing']);
  });

  it('WP-901 deliverables 4 to 6 relative links, anchors, external links and the index', () => {
    const build = buildSite(fixture('ok'));
    expect(build.problems).toEqual([]);
    const home = build.files.get('index.html') ?? '';
    expect(home).toContain('<a href="sub/page.html#second-part">the page</a>');
    expect(home).toContain('<a href="#overview">back</a>');
    expect(home).toContain('<table>');
    expect(home).toContain('<pre><code class="language-mermaid">graph TD; A--&gt;B\n</code></pre>');
    expect(home).toContain('<link rel="stylesheet" href="styles.css">');
    const page = build.files.get('sub/page.html') ?? '';
    expect(page).toContain('<link rel="stylesheet" href="../styles.css">');
    expect(page).toContain('<a href="../index.html">home</a>');
    expect(page).toContain('<a href="../sub/page.html" aria-current="page">A page</a>');
    expect(page).toContain('<a href="https://example.com/diagram.png">Diagram</a>');
    expect(build.index).toEqual({
      pages: [
        {
          path: 'index.html',
          source: 'index.md',
          title: 'Fixture home',
          anchors: ['fixture-home', 'overview'],
        },
        {
          path: 'sub/page.html',
          source: 'sub/page.md',
          title: 'A page',
          anchors: ['a-page', 'second-part', 'second-part-1'],
        },
      ],
      externalLinks: [
        { source: 'index.md', line: 3, target: 'https://example.com/docs' },
        { source: 'sub/page.md', line: 9, target: 'https://example.com/diagram.png' },
      ],
    });
  });

  it('WP-901 writeSite replaces the output directory', () => {
    const out = tempDir();
    writeSite(buildSite(fixture('ok')), out);
    writeSite(buildSite(fixture('ok')), out);
    expect([...readTree(out).keys()]).toEqual([
      'index.html',
      'index.json',
      'styles.css',
      'sub/page.html',
    ]);
  });
});

describe('dependencies', () => {
  it('WP-901 AC4 marked is the one new dependency, exactly pinned, with no dependencies of its own', () => {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['marked', 'yaml', 'zod']);
    const workspace = parse(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8')) as {
      catalog: Record<string, string>;
    };
    expect(workspace.catalog.marked).toMatch(/^\d+\.\d+\.\d+$/);
    const lock = parse(readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8')) as {
      packages: Record<string, Record<string, unknown>>;
      snapshots: Record<string, Record<string, unknown>>;
    };
    const key = `marked@${workspace.catalog.marked}`;
    expect(lock.packages[key]).toBeDefined();
    expect(lock.snapshots[key]?.dependencies).toBeUndefined();
    expect(lock.snapshots[key]?.optionalDependencies).toBeUndefined();
  });
});
