import { describe, expect, it } from 'vitest';
import { rootPrefix } from '../src/layout.ts';
import { navPages, parseNav } from '../src/nav.ts';
import { renderPage, resolveRelative } from '../src/render.ts';
import { Slugger, slugify } from '../src/slug.ts';

describe('slugs', () => {
  it('WP-901 deliverable 4 headings get stable, unique slugs', () => {
    expect(slugify('Envelopes & control numbers')).toBe('envelopes-control-numbers');
    expect(slugify('  Café  -- crème ')).toBe('cafe-creme');
    expect(slugify('`ctx.partner`')).toBe('ctxpartner');
    expect(slugify('!!!')).toBe('section');
    const slugger = new Slugger();
    expect(['A', 'A', 'A-1', 'A'].map((t) => slugger.slug(t))).toEqual([
      'a',
      'a-1',
      'a-1-1',
      'a-2',
    ]);
  });
});

describe('navigation', () => {
  const ok = 'title: G\nhome: index.md\nsections:\n  - title: S\n    pages: [a.md, b/c.md]\n';

  it('WP-901 deliverable 3 parses sections and page order', () => {
    const { nav, problems } = parseNav(ok);
    expect(problems).toEqual([]);
    expect(navPages(nav ?? { title: '', home: '', sections: [] })).toEqual([
      'index.md',
      'a.md',
      'b/c.md',
    ]);
  });

  it('WP-901 deliverable 3 rejects bad YAML, bad shapes, escaping paths and duplicates', () => {
    expect(parseNav('title: [').problems[0]).toMatch(/^nav.yaml: not valid YAML/);
    expect(parseNav('title: G\n').problems.length).toBeGreaterThan(0);
    expect(parseNav(ok.replace('a.md', '../a.md')).problems[0]).toMatch(/sections.0.pages.0/);
    expect(parseNav(ok.replace('a.md', 'a.txt')).problems.length).toBe(1);
    expect(parseNav(ok.replace('b/c.md', 'a.md')).problems).toEqual([
      'nav.yaml: a.md is listed more than once',
    ]);
    expect(parseNav('- a').problems[0]).toMatch(/\(root\)/);
  });
});

describe('rendering', () => {
  it('WP-901 deliverable 4 requires one h1, first', () => {
    expect(renderPage('p.md', 'Intro.\n\n## Part\n').problems).toEqual([
      'p.md:1: a page starts with one h1 heading',
    ]);
    expect(renderPage('p.md', '').title).toBe('p.md');
    expect(renderPage('p.md', '# One\n\n# Two\n').problems).toEqual([
      'p.md:3: a page has one h1, as its first heading',
    ]);
  });

  it('WP-901 deliverable 4 escapes code, keeps no highlighter, and drops unsafe languages', () => {
    const page = renderPage('p.md', '# T\n\n```\n<b>x</b>\n```\n\n```"><x\nz\n```\n\n`<i>`\n');
    expect(page.body).toContain('<pre><code>&lt;b&gt;x&lt;/b&gt;\n</code></pre>');
    expect(page.body).toContain('<pre><code>z\n</code></pre>');
    expect(page.body).toContain('<code>&lt;i&gt;</code>');
  });

  it('WP-901 deliverable 4 rewrites relative .md links and classifies the rest', () => {
    const md = [
      '# T',
      '',
      '[a](../x.md#Part%20one) [b](y.md?v=1) [c](/abs.md) [d](../../out.md) [e](img.png)',
      '[f](//cdn.example.com/a) [g](mailto:a@example.com "Mail") [h](#t) [i](z.md#)',
      '[j](bad%E0.md) ![k](javascript:alert(1)) ![](pic.md)',
    ].join('\n');
    const page = renderPage('sub/p.md', md);
    expect(page.links.map((l) => l.kind)).toEqual([
      'page',
      'page',
      'invalid',
      'invalid',
      'invalid',
      'external',
      'external',
      'anchor',
      'page',
      'page',
      'dropped',
      'page',
    ]);
    expect(page.links[0]).toEqual({
      kind: 'page',
      line: 3,
      target: '../x.md#Part%20one',
      path: 'x.md',
      anchor: 'Part one',
    });
    expect(page.links[1]).toMatchObject({ path: 'sub/y.md' });
    expect(page.links[9]).toMatchObject({ path: 'sub/bad%E0.md' });
    expect(page.body).toContain('<a href="../x.html#Part%20one">a</a>');
    expect(page.body).toContain('<a href="mailto:a@example.com" title="Mail">g</a>');
    expect(page.body).toContain('<a href="pic.html">pic.md</a>');
    expect(page.body).toContain(' k ');
    expect(page.body).not.toContain('img.png');
  });

  it('WP-903 deliverable 2 explicit anchors on headings and table cells', () => {
    const md = [
      '# T',
      '',
      '## Inbound settings {#sftp-in}',
      '',
      '| Field | Type |',
      '| --- | --- |',
      '| {#sftp-in-host} `host` | string |',
      '| {#PARSE_SYNTAX} plain | x |',
      '| {not an anchor} | y |',
      '',
      '## sftp-in',
      '',
      'See [host](#sftp-in-host).',
    ].join('\n');
    const page = renderPage('p.md', md);
    expect(page.problems).toEqual([]);
    expect(page.headings.map((h) => [h.text, h.slug])).toEqual([
      ['T', 't'],
      ['Inbound settings', 'sftp-in'],
      ['sftp-in', 'sftp-in-1'],
    ]);
    expect(page.anchors).toEqual(['t', 'sftp-in', 'sftp-in-host', 'PARSE_SYNTAX', 'sftp-in-1']);
    expect(page.body).toContain('<h2 id="sftp-in">Inbound settings</h2>');
    expect(page.body).toContain('<td><span id="sftp-in-host"></span><code>host</code></td>');
    expect(page.body).toContain('<td><span id="PARSE_SYNTAX"></span>plain</td>');
    expect(page.body).toContain('<td>{not an anchor}</td>');
  });

  it('WP-903 deliverable 2 a repeated explicit anchor is a problem', () => {
    const md = '# T\n\n## A {#x}\n\n| F |\n| - |\n| {#x} a |\n\n## B {#t}\n';
    expect(renderPage('p.md', md).problems).toEqual([
      'p.md:7: anchor #x is used more than once',
      'p.md:9: anchor #t is used more than once',
    ]);
  });

  it('WP-1004 REQ-WEB-019 a guide page may link the landing page the console serves beside it', () => {
    const home = renderPage('index.md', '# T\n\n[About](../welcome/index.html)\n');
    expect(home.links).toEqual([{ kind: 'landing', line: 3, target: '../welcome/index.html' }]);
    expect(home.problems).toEqual([]);
    expect(home.body).toContain('<a href="../welcome/index.html">About</a>');
    const deep = renderPage('a/b.md', '# T\n\n[About](../../welcome/index.html)\n');
    expect(deep.links.map((l) => l.kind)).toEqual(['landing']);
    expect(deep.body).toContain('<a href="../../welcome/index.html">About</a>');
    // Any other path out of the guide, the wrong depth, an anchor or an image stays invalid.
    const md = [
      '# T',
      '',
      '[a](../welcome/other.html) [b](welcome/index.html) [c](../../welcome/index.html)',
      '[d](../welcome/index.html#x) ![e](../welcome/index.html)',
    ].join('\n');
    expect(renderPage('index.md', md).links.map((l) => l.kind)).toEqual([
      'invalid',
      'invalid',
      'invalid',
      'invalid',
      'invalid',
    ]);
    // A landing page fragment does not link itself this way.
    const fragment = renderPage('landing.yaml', '[a](../welcome/index.html)', { fragment: true });
    expect(fragment.links.map((l) => l.kind)).toEqual(['invalid']);
  });

  it('WP-901 resolves paths inside the guide only', () => {
    expect(resolveRelative('a/b.md', './c/../d.md')).toBe('a/d.md');
    expect(resolveRelative('b.md', '../d.md')).toBeUndefined();
  });

  it('WP-901 deliverable 4 relative stylesheet and links work at any depth', () => {
    expect(rootPrefix('index.html')).toBe('');
    expect(rootPrefix('a/b/c.html')).toBe('../../');
  });
});
