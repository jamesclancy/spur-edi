// WP-901b: pages marked `status: planned` stay out of the published guide, and published pages
// carry no build notes or work package, question or change request ids.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildSite, listGuidePages, PLANNED_MARKER } from '../src/site.ts';

const fixture = fileURLToPath(new URL('./fixtures/planned', import.meta.url));
const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const temps: string[] = [];
const copyFixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-planned-'));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const htmlPaths = (files: Map<string, string>) =>
  [...files.keys()].filter((path) => path.endsWith('.html'));
const navOf = (html: string) => html.split('<nav')[1]?.split('</nav>')[0] ?? '';
const mainOf = (html: string) => html.split('<main')[1]?.split('</main>')[0] ?? '';

describe('WP-901b planned pages', () => {
  it('WP-901b AC1 a planned page is absent from the output, the navigation and index.json', () => {
    const build = buildSite(fixture);
    expect(build.problems).toEqual([]);
    expect(htmlPaths(build.files)).toEqual(['index.html', 'sub/page.html']);
    expect(build.index.pages.map((page) => page.source)).toEqual(['index.md', 'sub/page.md']);
    const index = JSON.parse(build.files.get('index.json') ?? '{}') as { pages: unknown[] };
    expect(index.pages).toEqual(build.index.pages);
    for (const path of htmlPaths(build.files)) {
      const nav = navOf(build.files.get(path) ?? '');
      expect(nav, path).toContain('Written page');
      expect(nav, path).not.toMatch(/soon|later|Later/);
    }
  });

  it('WP-901b AC2 a link to a planned page renders as its text with no link', () => {
    const build = buildSite(fixture);
    expect(build.problems).toEqual([]);
    const home = mainOf(build.files.get('index.html') ?? '');
    expect(home).toContain('<a href="sub/page.html">the written page</a>');
    expect(home).toContain('the soon page');
    expect(home).toContain('the later page');
    expect(home).not.toMatch(/href="[^"]*(?:soon|later)/);
    const page = mainOf(build.files.get('sub/page.html') ?? '');
    expect(page).toContain('Coming: soon.');
    expect(page).not.toMatch(/href="[^"]*soon/);
  });

  it('WP-901b AC2 a link to a page that does not exist still fails the build', () => {
    const dir = copyFixture();
    writeFileSync(join(dir, 'sub/page.md'), '# Written page\n\nSee [gone](../gone.md).\n');
    expect(buildSite(dir).problems).toEqual([
      'sub/page.md:3: broken link "../gone.md": no guide page gone.md',
    ]);
  });

  it('WP-901b AC3 removing the marker publishes the page', () => {
    const dir = copyFixture();
    const soon = readFileSync(join(dir, 'soon.md'), 'utf8');
    writeFileSync(join(dir, 'soon.md'), soon.replace(/^---\nstatus: planned\n---\n/, ''));
    const build = buildSite(dir);
    expect(build.problems).toEqual([]);
    expect(htmlPaths(build.files)).toEqual(['index.html', 'sub/page.html', 'soon.html']);
    expect(build.index.pages.map((page) => page.source)).toContain('soon.md');
    expect(navOf(build.files.get('index.html') ?? '')).toContain('<a href="soon.html">Soon</a>');
    expect(mainOf(build.files.get('index.html') ?? '')).toContain(
      '<a href="soon.html#soon">the soon page</a>',
    );
    expect(mainOf(build.files.get('sub/page.html') ?? '')).toContain(
      '<a href="../soon.html">soon</a>',
    );
    expect(mainOf(build.files.get('soon.html') ?? '')).not.toContain('status:');
  });

  it('WP-901b deliverable 1 front matter other than the marker is a build problem', () => {
    const dir = copyFixture();
    writeFileSync(join(dir, 'soon.md'), '---\nstatus: draft\n---\n# Soon\n');
    expect(buildSite(dir).problems).toEqual([
      `soon.md:1: front matter may only be "${PLANNED_MARKER}"`,
    ]);
  });
});

describe('WP-901b the real guide', () => {
  const build = buildSite(guideDir);
  const published = htmlPaths(build.files);

  it('WP-901b AC4 no published page mentions a work package, question or change request id', () => {
    expect(build.problems).toEqual([]);
    expect(published.length).toBeGreaterThan(0);
    // Allowlist: empty. Readers have no use for internal planning ids.
    const allowed: string[] = [];
    for (const path of published) {
      const ids = (build.files.get(path) ?? '').match(/\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/g);
      expect(
        (ids ?? []).filter((id) => !allowed.includes(id)),
        path,
      ).toEqual([]);
    }
  });

  it('WP-901b AC5 the home page keeps its audience sentence and has no build notes', () => {
    const source = readFileSync(join(guideDir, 'index.md'), 'utf8');
    const home = build.files.get('index.html') ?? '';
    for (const text of [source, home]) {
      expect(text).toMatch(/This guide is for the people who set up and run Spur/);
      expect(text).not.toMatch(/written in Markdown/);
      expect(text).not.toMatch(/docs:build/);
      expect(text).not.toMatch(/docs\/runbooks/);
      expect(text).not.toMatch(/still planned/);
      expect(text).not.toMatch(/work package/);
    }
  });

  it('WP-901b AC6 every guide page is published or marked planned; none says "This page is planned"', () => {
    const sources = new Set(build.index.pages.map((page) => page.source));
    for (const page of listGuidePages(guideDir)) {
      const text = readFileSync(join(guideDir, page), 'utf8');
      expect(text, page).not.toMatch(/This page is planned/);
      const planned = text.startsWith(`---\n${PLANNED_MARKER}\n---\n`);
      expect(sources.has(page) !== planned, page).toBe(true);
    }
  });
});
