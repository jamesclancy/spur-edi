import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { checkBudget, LANDING_BUDGET } from '../src/landing/budget.ts';
import { buildLanding, readGuideIndex, writeLanding } from '../src/landing/build.ts';
import { pngSize, svgProblems, svgSize, svgTitleDesc } from '../src/landing/images.ts';
import { PART_IDS, parseLanding } from '../src/landing/source.ts';
import { clipProblems, readWebm } from '../src/landing/webm.ts';
import { checkWording, parseExceptions } from '../src/landing/wording.ts';
import { buildSite } from '../src/site.ts';
import { png, webm } from './landing/bytes.ts';

const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const landingDir = fileURLToPath(new URL('../../../docs/landing', import.meta.url));
const fullFixture = fileURLToPath(new URL('./fixtures/landing/full', import.meta.url));
const guideCli = fileURLToPath(new URL('../src/cli/build.ts', import.meta.url));
const landingCli = fileURLToPath(new URL('../src/cli/landing.ts', import.meta.url));
const guideSite = buildSite(guideDir);
const guide = guideSite.index.pages;

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'landing-'));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

type Yaml = { parts: { id: string; blocks: Record<string, unknown>[] }[] } & Record<
  string,
  unknown
>;

/** A copy of the full fixture, changed by `edit` (landing.yaml) and `files` (written as given). */
function fixture(
  edit: (yaml: Yaml) => void = () => {},
  files: Record<string, Buffer | string | null> = {},
): string {
  const dir = tempDir();
  cpSync(fullFixture, dir, { recursive: true });
  const yaml = parse(readFileSync(join(dir, 'landing.yaml'), 'utf8')) as Yaml;
  edit(yaml);
  writeFileSync(join(dir, 'landing.yaml'), stringify(yaml));
  for (const [name, content] of Object.entries(files)) {
    if (content === null) unlinkSync(join(dir, name));
    else writeFileSync(join(dir, name), content);
  }
  return dir;
}

function part(yaml: Yaml, index: number): Yaml['parts'][number] {
  const found = yaml.parts[index];
  if (found === undefined) throw new Error(`no part ${index}`);
  return found;
}
function blk(yaml: Yaml, p: number, b: number): Record<string, unknown> {
  const found = part(yaml, p).blocks[b];
  if (found === undefined) throw new Error(`no block ${p}.${b}`);
  return found;
}

const build = (dir: string) => buildLanding(dir, guide);
const html = (dir: string) => build(dir).files.get('index.html')?.toString('utf8') ?? '';
const clipBlock = (yaml: Yaml) => yaml.parts[2]?.blocks[0]?.clip as Record<string, unknown>;
const readTree = (dir: string) =>
  new Map(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file.slice(dir.length + 1), readFileSync(file)]),
  );

describe('AC1 build and determinism (REQ-WEB-018)', () => {
  it('REQ-WEB-018 AC1 the CLI writes dist-landing from docs/landing after the guide build, byte-identical twice', () => {
    const guideOut = tempDir();
    execFileSync(process.execPath, [guideCli, '--out', guideOut]);
    const index = join(guideOut, 'index.json');
    const first = tempDir();
    const second = tempDir();
    const out = execFileSync(process.execPath, [landingCli, '--index', index, '--out', first], {
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [landingCli, '--index', index, '--out', second]);
    const a = readTree(first);
    const b = readTree(second);
    // WP-1003: the real page ships the how-it-works diagram, one still that serves both themes;
    // WP-1002b: and the committed screenshot set, each file the manifest lists.
    const shots = JSON.parse(
      readFileSync(join(landingDir, 'assets/shots/manifest.json'), 'utf8'),
    ) as { images: { file: string }[]; clips: { file: string; poster: { file: string } }[] };
    const generated = [
      ...shots.images.map((i) => i.file),
      ...shots.clips.flatMap((c) => [c.file, c.poster.file]),
    ].map((file) => `assets/${file}`);
    expect([...a.keys()]).toEqual(
      ['assets/how-it-works.svg', ...generated, 'index.html', 'manifest.json', 'styles.css'].sort(),
    );
    for (const [path, bytes] of a)
      expect(bytes.equals(b.get(path) ?? Buffer.alloc(0)), path).toBe(true);
    const perTheme = 1 + shots.images.length / 2 + shots.clips.length;
    expect(out).toMatch(new RegExp(`light theme: ${perTheme} stills`));
    expect(out).toMatch(new RegExp(`dark theme: ${perTheme} stills`));
    expect(out).toMatch(new RegExp(`clips \\(both themes\\): ${shots.clips.length}`));
  });

  it('REQ-WEB-018 AC1 the manifest lists each output file with its size and SHA-256', () => {
    const result = build(fullFixture);
    expect(result.problems).toEqual([]);
    const manifest = JSON.parse(result.files.get('manifest.json')?.toString() ?? '{}') as {
      files: { path: string; bytes: number; sha256: string }[];
    };
    const listed = manifest.files.map((f) => f.path);
    expect(listed).toEqual([...result.files.keys()].filter((p) => p !== 'manifest.json'));
    expect(listed).toContainEqual(
      expect.stringMatching(/^assets\/route-clip\.[0-9a-f]{12}\.webm$/),
    );
    for (const entry of manifest.files) {
      expect(entry.bytes).toBe(result.files.get(entry.path)?.length);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(build(fullFixture).files).toEqual(result.files);
  });

  it('REQ-WEB-018 AC1 the CLI fails and writes nothing without the guide index or on a problem', () => {
    const out = join(tempDir(), 'out');
    const missing = spawnSync(
      process.execPath,
      [landingCli, '--index', join(out, 'none.json'), '--out', out],
      {
        encoding: 'utf8',
      },
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/run pnpm docs:build first/);
    const bad = fixture((y) => {
      y.parts.pop();
    });
    const guideOut = tempDir();
    execFileSync(process.execPath, [guideCli, '--out', guideOut]);
    const failed = spawnSync(
      process.execPath,
      [landingCli, '--source', bad, '--index', join(guideOut, 'index.json'), '--out', out],
      { encoding: 'utf8' },
    );
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/missing part "get-started"/);
    expect(() => readdirSync(out)).toThrow();
  });

  it('REQ-WEB-018 readGuideIndex reports a file that is not an index', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'bad.json'), '{');
    writeFileSync(join(dir, 'empty.json'), '{}');
    expect(readGuideIndex(join(dir, 'bad.json'))).toEqual({
      problem: expect.stringMatching(/bad\.json: not valid JSON/),
    });
    expect(readGuideIndex(join(dir, 'empty.json'))).toEqual({
      problem: expect.stringMatching(/empty\.json: no pages list$/),
    });
  });

  it('REQ-WEB-018 writeLanding replaces the output directory', () => {
    const out = tempDir();
    writeFileSync(join(out, 'stale.txt'), 'x');
    writeLanding(build(fullFixture), out);
    expect(readTree(out).has('stale.txt')).toBe(false);
    expect(readTree(out).has('assets/how-it-works.svg')).toBe(true);
  });
});

describe('AC2 link check (REQ-WEB-019)', () => {
  it('REQ-WEB-019 AC2 the get-started links pass against the guide index', () => {
    const result = build(landingDir);
    expect(result.problems).toEqual([]);
    const page = result.files.get('index.html')?.toString() ?? '';
    const get = page.slice(page.indexOf('<h2 id="get-started">'));
    for (const href of [
      '../docs/getting-started.html',
      '../docs/starter-kit.html',
      '../docs/index.html',
    ]) {
      expect(get).toContain(`href="${href}"`);
    }
  });

  it('REQ-WEB-019 AC2 a guide link to a missing page fails with the file, key and target', () => {
    const dir = fixture(() => {}, { 'who.md': 'See [nothing](no-such-page.md).\n' });
    expect(build(dir).problems).toEqual([
      'who.md:1: parts.1.blocks.0: broken link "no-such-page.md": no guide page no-such-page.md (it does not exist or is still planned)',
    ]);
  });

  it('REQ-WEB-019 WP-901b a link to a planned guide page fails the landing link check', () => {
    // A planned page is left out of the guide's index. Once every page of the real guide is
    // written, one written page is left out here instead, as if it were still planned (WP-919).
    const planned = guideSite.planned[0] ?? 'grammars/edifact.md';
    const pages = guide.filter((page) => page.source !== planned);
    const dir = fixture(() => {}, { 'who.md': `See [later](${planned}).\n` });
    expect(buildLanding(dir, pages).problems).toEqual([
      `who.md:1: parts.1.blocks.0: broken link "${planned}": no guide page ${planned} (it does not exist or is still planned)`,
    ]);
  });

  it('REQ-WEB-019 AC2 a guide link to a missing anchor fails with the file, key and target', () => {
    const dir = fixture((y) => {
      part(y, 4).blocks[0] = { text: 'See [this](getting-started.md#no-such-anchor).' };
    });
    expect(build(dir).problems).toEqual([
      'landing.yaml:1: parts.4.blocks.0: broken link "getting-started.md#no-such-anchor": no heading with anchor #no-such-anchor in getting-started.md',
    ]);
  });

  it('REQ-WEB-019 AC2 an in-page anchor without a heading fails with the file, key and target', () => {
    const dir = fixture((y) => {
      part(y, 0).blocks[0] = { text: 'See [below](#pricing).' };
    });
    expect(build(dir).problems).toEqual([
      'landing.yaml:1: parts.0.blocks.0: broken link "#pricing": no heading with anchor #pricing on the landing page',
    ]);
  });

  it('REQ-WEB-019 AC2 absolute, non-page and disallowed-scheme links fail; external links are listed', () => {
    const dir = fixture(() => {}, {
      'who.md':
        '[a](/docs/index.html) [b](picture.png) [c](javascript:alert(1)) [d](https://example.com/x)\n',
    });
    const result = build(dir);
    expect(result.problems).toEqual([
      'who.md:1: parts.1.blocks.0: broken link "/docs/index.html": absolute paths are not allowed; link relatively',
      'who.md:1: parts.1.blocks.0: broken link "picture.png": not a guide page (.md)',
      'who.md:1: parts.1.blocks.0: broken link "javascript:alert(1)": scheme not allowed',
    ]);
    expect(result.externalLinks.map((l) => l.target)).toContain('https://example.com/x');
  });

  it('REQ-WEB-019 a guide home missing from the index fails the build', () => {
    const result = buildLanding(
      fullFixture,
      guide.filter((p) => p.source !== 'index.md'),
    );
    expect(result.problems).toContain('guide index: no guide home page index.md');
  });
});

describe('AC3 structure (REQ-WEB-007)', () => {
  it('REQ-WEB-007 AC3 a missing part fails with the file and key', () => {
    const dir = fixture((y) => {
      y.parts.splice(3, 2);
    });
    expect(build(dir).problems).toEqual([
      'landing.yaml: parts: missing part "how-it-works"',
      'landing.yaml: parts: missing part "get-started"',
    ]);
  });

  it('REQ-WEB-007 AC3 parts out of order fail with the file and key', () => {
    const dir = fixture((y) => {
      const [a, b] = [part(y, 0), part(y, 1)];
      y.parts[0] = b;
      y.parts[1] = a;
    });
    const problems = build(dir).problems;
    expect(problems[0]).toMatch(
      /^landing\.yaml: parts\.0\.id: expected "use-cases", found "who-can-use-it" \(parts out of order\)/,
    );
    expect(problems[1]).toMatch(
      /^landing\.yaml: parts\.1\.id: expected "who-can-use-it", found "use-cases"/,
    );
  });

  it('REQ-WEB-007 AC3 an image without alt text fails with the file and key', () => {
    const dir = fixture((y) => {
      delete (blk(y, 0, 1).image as Record<string, unknown>).alt;
    });
    expect(build(dir).problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts\.0\.blocks\.1\.image\.alt: /),
    ]);
  });

  it('REQ-WEB-007 AC3 an unknown key fails with the file and key, at every level', () => {
    expect(
      build(
        fixture((y) => {
          y.theme = 'x';
        }),
      ).problems,
    ).toEqual(['landing.yaml: theme: unknown key']);
    expect(
      build(
        fixture((y) => {
          (part(y, 0) as Record<string, unknown>).hero = 1;
        }),
      ).problems,
    ).toEqual(['landing.yaml: parts.0.hero: unknown key']);
    const extraImageKey = fixture((y) => {
      (blk(y, 0, 1).image as Record<string, unknown>).src = 'a.png';
    });
    expect(build(extraImageKey).problems).toEqual([
      'landing.yaml: parts.0.blocks.1.image.src: unknown key',
    ]);
    const extraBlockKey = fixture((y) => {
      part(y, 0).blocks[0] = { text: 'x', video: 'y' };
    });
    expect(build(extraBlockKey).problems).toEqual([
      'landing.yaml: parts.0.blocks.0.video: unknown key',
      'landing.yaml: parts.0.blocks.0: a block holds exactly one of text, markdown, image, clip, diagram',
    ]);
  });

  it('REQ-WEB-007 AC3 other malformed sources fail with the file and key', () => {
    expect(parseLanding('a: [').problems[0]).toMatch(/^landing\.yaml: not valid YAML/);
    expect(parseLanding('title: x\nsummary: y\nparts: 3\n').problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts: /),
    ]);
    const noBlocks = {
      title: 'x',
      summary: 'y',
      parts: PART_IDS.map((id) => ({ id, title: id, blocks: [] })),
    };
    expect(parseLanding(stringify(noBlocks)).problems[0]).toMatch(
      /^landing\.yaml: parts\.0\.blocks: /,
    );
    const scalarBlock = {
      ...noBlocks,
      parts: noBlocks.parts.map((p) => ({ ...p, blocks: ['x'] })),
    };
    expect(parseLanding(stringify(scalarBlock)).problems[0]).toMatch(
      /^landing\.yaml: parts\.0\.blocks\.0: a block is a map/,
    );
    const extra = {
      ...noBlocks,
      parts: [...noBlocks.parts, { id: 'pricing', title: 'p', blocks: [{ text: 'x' }] }],
    };
    expect(parseLanding(stringify(extra)).problems).toContain(
      'landing.yaml: parts.5.id: expected "(none)", found "pricing"; the parts are use-cases, who-can-use-it, feature-tour, how-it-works, get-started in that order',
    );
    expect(build(tempDir()).problems).toEqual(['landing.yaml: missing']);
    const missingFragment = fixture(() => {}, { 'who.md': null });
    expect(build(missingFragment).problems).toEqual([
      'landing.yaml: parts.1.blocks.0.markdown: missing file who.md',
    ]);
    const heading = fixture(() => {}, { 'who.md': '## Who\n\nEveryone.\n' });
    expect(build(heading).problems).toEqual([
      'who.md: parts.1.blocks.0: headings are not allowed in landing text; each part has its own h2',
    ]);
  });

  it('REQ-WEB-007 AC3 the built page has lang, one h1, one h2 per part, a skip link and landmarks', () => {
    for (const dir of [landingDir, fullFixture]) {
      const page = html(dir);
      expect(page).toMatch(/<html lang="en">/);
      expect(page.match(/<h1[\s>]/g)).toHaveLength(1);
      const h2 = [...page.matchAll(/<h2 id="([^"]+)">/g)].map((m) => m[1]);
      expect(h2).toEqual([...PART_IDS]);
      expect(page).toMatch(/<a class="skip-link" href="#main">/);
      expect(page).toMatch(/<header[\s>]/);
      expect(page).toMatch(/<main id="main" tabindex="-1">/);
      expect(page).toMatch(/<footer[\s>]/);
      for (const id of PART_IDS) expect(page).toContain(`<li><a href="#${id}">`);
    }
  });

  it('REQ-WEB-007 AC3 raw HTML in Markdown stays escaped (WP-901 AC3)', () => {
    const dir = fixture(() => {}, { 'who.md': 'Hello <b onclick="x()">there</b>\n' });
    const page = html(dir);
    expect(page).toContain('&lt;b onclick=&quot;x()&quot;&gt;');
    expect(page).not.toMatch(/<b onclick/);
  });
});

describe('AC4 no third party (REQ-WEB-018)', () => {
  const thirdPartyProblems = (page: string, css: string): string[] => {
    const found: string[] = [];
    if (/<script[\s>]/i.test(page)) found.push('script');
    if (/\son[a-z]+\s*=/i.test(page)) found.push('on* attribute');
    if (/javascript:/i.test(page)) found.push('javascript: URL');
    for (const m of page.matchAll(/<(link|img|source|video)\b[^>]*>/gi)) {
      for (const a of m[0].matchAll(/\s(?:href|src|srcset|poster)="([^"]*)"/g)) {
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(a[1] ?? '')) found.push(`${m[1]} ${a[1]}`);
        if (m[1] !== 'link' && !(a[1] ?? '').startsWith('assets/'))
          found.push(`${m[1]} outside assets ${a[1]}`);
      }
    }
    for (const style of [
      css,
      ...[...page.matchAll(/<style[\s\S]*?<\/style>/gi)].map((m) => m[0]),
    ]) {
      if (/@import|url\(/i.test(style)) found.push('style import or url()');
    }
    return found;
  };

  it('REQ-WEB-018 AC4 the output has no script, event attribute, javascript: URL or outside reference', () => {
    for (const dir of [landingDir, fullFixture]) {
      const result = build(dir);
      expect(
        thirdPartyProblems(
          String(result.files.get('index.html')),
          String(result.files.get('styles.css')),
        ),
      ).toEqual([]);
    }
  });

  it('REQ-WEB-018 AC4 the third-party scan itself catches each case', () => {
    expect(
      thirdPartyProblems(
        '<script></script><a onclick="x"></a><a href="javascript:x"></a><img src="https://cdn.example.com/a.png"><source srcset="//x.example/a.png"><video poster="other/p.png">',
        '@import "x.css";',
      ),
    ).toHaveLength(9);
  });

  it.each([
    ['script', '<script>alert(1)</script>', /a script element/],
    ['foreignObject', '<foreignObject><div/></foreignObject>', /a foreignObject element/],
    ['onload', '<rect onload="x()"/>', /an event attribute \(onload\)/],
    [
      'external href',
      '<image href="https://img.example.com/a.png"/>',
      /an external reference \(href=/,
    ],
    [
      'external xlink:href',
      '<use xlink:href="other.svg#a"/>',
      /an external reference \(xlink:href=/,
    ],
    ['style import', '<style>@import "https://x.example/a.css";</style>', /a style @import/],
    [
      'style url',
      '<style>rect { fill: url(https://x.example/a.svg#p); }</style>',
      /an external url/,
    ],
    ['doctype', '<!DOCTYPE svg [<!ENTITY x "y">]>', /a DOCTYPE or entity/],
  ])('REQ-WEB-018 AC4 an SVG holding %s fails the build', (_name, inner, message) => {
    const svg = readFileSync(join(fullFixture, 'assets/how-it-works.svg'), 'utf8').replace(
      '</svg>',
      `${inner}\n</svg>`,
    );
    const problems = build(fixture(() => {}, { 'assets/how-it-works.svg': svg })).problems;
    expect(
      problems.some((p) => p.startsWith('assets/how-it-works.svg: SVG holds') && message.test(p)),
    ).toBe(true);
  });

  const NS =
    'xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" xmlns:h="http://www.w3.org/1999/xhtml"';
  it.each([
    [
      'an SVG-namespace s:script',
      '<s:script>alert(1)</s:script>',
      /a prefixed element \(s:script\)/,
    ],
    [
      'an SVG-namespace s:foreignObject',
      '<s:foreignObject/>',
      /a prefixed element \(s:foreignObject\)/,
    ],
    [
      'an XHTML-namespace h:script',
      '<h:script>alert(1)</h:script>',
      /a prefixed element \(h:script\)/,
    ],
    [
      'an event attribute on a prefixed element',
      '<s:rect s:onclick="x()"/>',
      /an event attribute \(s:onclick\)/,
    ],
    ['a prefixed event attribute', '<rect x:onload="x()"/>', /an event attribute \(x:onload\)/],
    [
      'animate targeting href',
      '<a href="#g"><animate attributeName="href" to="javascript:alert(1)"/></a>',
      /an animation of href/,
    ],
    [
      'set targeting xlink:href',
      '<a xlink:href="#g"><set attributeName="xlink:href" to="javascript:alert(1)"/></a>',
      /an animation of xlink:href/,
    ],
    [
      'a prefixed external href',
      '<use x:href="https://img.example.com/a.svg#p"/>',
      /an external reference \(x:href=/,
    ],
  ])('REQ-WEB-018 AC4 an SVG holding %s is refused', (_name, inner, message) => {
    const problems = svgProblems('a.svg', `<svg ${NS} viewBox="0 0 1 1">${inner}</svg>`);
    expect(
      problems.some((p) => message.test(p)),
      problems.join('; '),
    ).toBe(true);
    const svg = readFileSync(join(fullFixture, 'assets/how-it-works.svg'), 'utf8').replace(
      '</svg>',
      `${inner}\n</svg>`,
    );
    const built = build(fixture(() => {}, { 'assets/how-it-works.svg': svg })).problems;
    expect(
      built.some((p) => p.startsWith('assets/how-it-works.svg: SVG holds') && message.test(p)),
    ).toBe(true);
  });

  it('REQ-WEB-018 AC4 an animation of another attribute is allowed', () => {
    expect(
      svgProblems('a.svg', '<svg><rect><animate attributeName="opacity" to="0"/></rect></svg>'),
    ).toEqual([]);
  });

  it('REQ-WEB-018 AC4 local references inside an SVG are allowed', () => {
    expect(
      svgProblems(
        'a.svg',
        '<svg><use href="#g"/><rect fill="url(#g)"/><use xlink:href="#g"/></svg>',
      ),
    ).toEqual([]);
  });
});

describe('AC7 image rules (REQ-WEB-020)', () => {
  it('REQ-WEB-020 AC7 an unreferenced asset fails the build', () => {
    const dir = fixture(() => {}, { 'assets/stray.png': png(4, 4) });
    expect(build(dir).problems).toEqual([
      'assets/stray.png: asset is not referenced by landing.yaml',
    ]);
  });

  it('REQ-WEB-020 AC7 a missing asset fails the build', () => {
    const dir = fixture(() => {}, { 'assets/tour-dark.png': null });
    expect(build(dir).problems).toEqual([
      'landing.yaml: parts.0.blocks.1.image.dark: missing asset assets/tour-dark.png',
    ]);
  });

  it('REQ-WEB-020 AC7 a theme pair with only one side fails the build', () => {
    const dir = fixture(
      (y) => {
        delete (blk(y, 0, 1).image as Record<string, unknown>).dark;
      },
      { 'assets/tour-dark.png': null },
    );
    expect(build(dir).problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts\.0\.blocks\.1\.image\.dark: /),
    ]);
  });

  it('REQ-WEB-020 AC7 a referenced pair renders as picture with the dark media query, width, height and alt', () => {
    const page = html(fullFixture);
    expect(page).toContain(
      '<source srcset="assets/tour-dark.png" media="(prefers-color-scheme: dark)" width="320" height="180">',
    );
    expect(page).toContain(
      '<img src="assets/tour-light.png" alt="The route list with two invented routes" width="320" height="180">',
    );
    expect(page).toMatch(/<picture>\n<source/);
  });

  it('REQ-WEB-020 AC7 images below the first part load lazily, the first part eagerly', () => {
    const lazy = fixture((y) => {
      const image = blk(y, 0, 1);
      part(y, 0).blocks.splice(1, 1);
      part(y, 1).blocks.push(image);
    });
    expect(html(lazy)).toMatch(/<img src="assets\/tour-light\.png"[^>]*loading="lazy">/);
    expect(html(fullFixture)).not.toMatch(/<img src="assets\/tour-light\.png"[^>]*loading/);
  });

  it('REQ-WEB-020 AC7 a non-PNG still, a pair of different sizes and an SVG without a size fail', () => {
    expect(build(fixture(() => {}, { 'assets/tour-dark.png': 'not a png' })).problems).toEqual([
      'assets/tour-dark.png: not a PNG file',
    ]);
    expect(build(fixture(() => {}, { 'assets/tour-dark.png': png(300, 180) })).problems).toEqual([
      'landing.yaml: parts.0.blocks.1.image: light and dark sides differ in size (320x180, 300x180)',
    ]);
    const unsized = readFileSync(join(fullFixture, 'assets/how-it-works.svg'), 'utf8').replace(
      ' viewBox="0 0 320 120" width="320" height="120"',
      '',
    );
    expect(build(fixture(() => {}, { 'assets/how-it-works.svg': unsized })).problems).toEqual([
      'assets/how-it-works.svg: SVG has no width and height or viewBox',
    ]);
  });

  it('REQ-WEB-020 AC7 the diagram needs a title and a desc and renders them as its text', () => {
    const svg = readFileSync(join(fullFixture, 'assets/how-it-works.svg'), 'utf8').replace(
      /<desc>.*<\/desc>\n/,
      '',
    );
    expect(build(fixture(() => {}, { 'assets/how-it-works.svg': svg })).problems).toEqual([
      'assets/how-it-works.svg: the diagram needs a title and a desc',
    ]);
    expect(html(fullFixture)).toMatch(
      /<img src="assets\/how-it-works\.svg" alt="How Spur works: A partner sends/,
    );
  });

  it('REQ-WEB-020 image header helpers read sizes and text', () => {
    expect(pngSize(png(7, 3))).toEqual({ width: 7, height: 3 });
    expect(pngSize(Buffer.alloc(30))).toBeUndefined();
    expect(svgSize('<svg viewBox="0 0 10.4 20">')).toEqual({ width: 10, height: 20 });
    expect(svgSize('<svg width="5" height="6">')).toEqual({ width: 5, height: 6 });
    expect(svgSize('<svg viewBox="0 0 0 0">')).toBeUndefined();
    expect(svgSize('<rect/>')).toBeUndefined();
    expect(svgTitleDesc('<svg><title>A &amp; B</title></svg>')).toEqual({ title: 'A & B' });
  });
});

describe('AC10 clip rules (Q-1161, CR-178)', () => {
  it('Q-1161 WP-1006 AC8 a clip renders with controls, sound, captions, playsinline, preload none, poster, caption, steps and transcript', () => {
    const page = html(fullFixture);
    const video = /<video\b[^>]*>/.exec(page)?.[0] ?? '';
    for (const attr of [
      ' controls',
      ' playsinline',
      ' preload="none"',
      ' width="320"',
      ' height="180"',
    ]) {
      expect(video).toContain(attr);
    }
    expect(video).not.toMatch(/\smuted\b/);
    expect(video).toContain('poster="assets/route-poster.png"');
    expect(video).toContain('aria-describedby="clip-1-steps"');
    expect(video).not.toMatch(/autoplay|loop/);
    expect(page).toContain(
      '<track kind="captions" srclang="en" label="English" src="assets/route-clip.vtt" default>',
    );
    expect(page).toMatch(
      /<a href="assets\/route-clip\.[0-9a-f]{12}\.webm">Download the clip \(WebM\)<\/a>\n<\/video>/,
    );
    expect(page).toContain('<figcaption>Building a route.</figcaption>');
    expect(page).toMatch(
      /<ol class="clip-steps" id="clip-1-steps">\n<li>Open the route list\.<\/li>/,
    );
    expect(page).toMatch(
      /<img class="clip-poster" src="assets\/route-poster\.png" alt="[^"]+"[^>]*aria-describedby="clip-1-steps"/,
    );
    expect(page).toContain(
      '<details class="clip-transcript">\n<summary>Transcript: Building a route.</summary>\n<p>We open the route list. It shows two invented routes.</p>',
    );
    expect(page).not.toMatch(/autoplay|\sloop[\s>=]/);
  });

  it('Q-1161 WP-1002b AC5 WP-1006 Q-1259 a clip names its content-hashed WebM file as the video source', () => {
    const built = build(fullFixture);
    const page = built.files.get('index.html')?.toString('utf8') ?? '';
    const name = /<source src="assets\/(route-clip\.[0-9a-f]{12}\.webm)" type="video\/webm">/.exec(
      page,
    )?.[1];
    expect(name).toBeDefined();
    const bytes = built.files.get(`assets/${name}`);
    expect(bytes).toBeDefined();
    expect(
      createHash('sha256')
        .update(bytes ?? '')
        .digest('hex')
        .slice(0, 12),
    ).toBe(name?.split('.')[1]);
    expect(built.files.has('assets/route-clip.webm')).toBe(false);
    expect(built.files.has('assets/route-clip.vtt')).toBe(true);
    const video = /<video\b[\s\S]*?<\/video>/.exec(page)?.[0] ?? '';
    expect(video.match(/<source\b/g)).toHaveLength(1);
  });

  it('Q-1161 AC10 WP-1006 AC8 reduced motion hides the video and shows the poster, without script', () => {
    const css = build(fullFixture).files.get('styles.css')?.toString() ?? '';
    expect(css).toMatch(/\.clip \.clip-poster \{ display: none; \}/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\n {2}\.landing \.clip video \{ display: none; \}\n {2}\.landing \.clip \.clip-poster \{ display: block; \}\n\}/,
    );
  });

  it.each([
    ['no audio track', webm({ audio: [] }), /has 0 audio tracks; a clip has exactly one \(Opus\)/],
    [
      'two audio tracks',
      webm({ audio: ['A_OPUS', 'A_OPUS'] }),
      /has 2 audio tracks; a clip has exactly one \(Opus\)/,
    ],
    ['a non-Opus audio track', webm({ audio: ['A_VORBIS'] }), /audio codec A_VORBIS is not Opus/],
    ['a non-VP9 video track', webm({ codec: 'V_VP8' }), /video codec V_VP8 is not VP9/],
    ['audio at 44.1 kHz', webm({ sampleRate: 44_100 }), /audio sample rate 44100 is not 48 kHz/],
    ['six audio channels', webm({ channels: 6 }), /audio has 6 channels; mono or stereo only/],
    ['a non-WebM file', Buffer.from('RIFF....AVI '), /not a WebM file: not an EBML file/],
    [
      'a Matroska (not WebM) document',
      webm({ docType: 'matroska' }),
      /not a WebM file: document type "matroska"/,
    ],
  ])('REQ-WEB-020 WP-1006 AC2 a clip with %s fails the build', (_name, bytes, message) => {
    const problems = build(fixture(() => {}, { 'assets/route-clip.webm': bytes })).problems;
    expect(problems.some((p) => p.startsWith('assets/route-clip.webm: ') && message.test(p))).toBe(
      true,
    );
  });

  it('Q-1161 AC10 a clip without a poster or without a text alternative fails with the file and key', () => {
    const noPoster = fixture((y) => void delete clipBlock(y).poster, {
      'assets/route-poster.png': null,
    });
    expect(build(noPoster).problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts\.2\.blocks\.0\.clip\.poster: /),
    ]);
    const noSteps = fixture((y) => void delete clipBlock(y).steps);
    expect(build(noSteps).problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts\.2\.blocks\.0\.clip\.steps: /),
    ]);
    const emptySteps = fixture((y) => {
      clipBlock(y).steps = [];
    });
    expect(build(emptySteps).problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts\.2\.blocks\.0\.clip\.steps: /),
    ]);
    const noCaption = fixture((y) => void delete clipBlock(y).caption);
    expect(build(noCaption).problems).toEqual([
      expect.stringMatching(/^landing\.yaml: parts\.2\.blocks\.0\.clip\.caption: /),
    ]);
  });

  it('WP-1006 AC3 WCAG 1.2.2 a clip without its caption track or narration fails the build', () => {
    const noVtt = fixture(() => {}, { 'assets/route-clip.vtt': null });
    expect(build(noVtt).problems).toEqual([
      'landing.yaml: parts.2.blocks.0.clip.file: missing asset assets/route-clip.vtt',
    ]);
    const noNarration = fixture(() => {}, { 'narration/route-clip.yaml': null });
    expect(build(noNarration).problems).toEqual([
      'landing.yaml: parts.2.blocks.0.clip: no narration narration/route-clip.yaml',
    ]);
  });

  it('WP-1006 AC3 a cue that differs from the narration fails the build', () => {
    const vtt = readFileSync(join(fullFixture, 'assets/route-clip.vtt'), 'utf8');
    const edited = fixture(() => {}, {
      'assets/route-clip.vtt': vtt.replace('We save the route.', 'We save the routes.'),
    });
    expect(build(edited).problems).toEqual([
      'assets/route-clip.vtt: cues for save say "We save the routes.", but narration line 4 (save) says "We save the route."',
    ]);
  });

  it('Q-1161 readWebm reads tracks, audio format and duration, from Info or from the last block', () => {
    expect(readWebm(webm({ durationMs: 4000 }))).toEqual({
      docType: 'webm',
      tracks: [
        { type: 1, codec: 'V_VP9' },
        { type: 2, codec: 'A_OPUS', channels: 1, sampleRate: 48_000 },
      ],
      durationMs: 4000,
    });
    expect(readWebm(webm({ lastBlockMs: 25_000 }))).toMatchObject({ durationMs: 25_000 });
    expect(readWebm(webm({ lastBlockMs: 45_000 }))).toMatchObject({ durationMs: 45_000 });
    expect(readWebm(webm({ codec: 'V_VP8', audio: [], durationMs: 10 }))).toMatchObject({
      tracks: [{ codec: 'V_VP8' }],
    });
  });

  it('Q-1161 readWebm refuses truncated and malformed input with the exact reason', () => {
    // An empty EBML header, then a Void element that declares 100 bytes but holds 3.
    const pastEnd = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0xec, 0xe4, 1, 2, 3]);
    expect(readWebm(pastEnd)).toEqual({ error: 'element ec runs past the end' });
    expect(readWebm(webm().subarray(0, 60))).toEqual({
      error: expect.stringMatching(/^malformed element size at byte \d+$/),
    });
    // An empty EBML header, then a zero byte, which no element id starts with.
    expect(readWebm(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x00]))).toEqual({
      error: 'malformed element id at byte 5',
    });
    expect(readWebm(Buffer.from('RIFF'))).toEqual({ error: 'not an EBML file' });
  });

  const TRACKS = [
    { type: 1, codec: 'V_VP9' },
    { type: 2, codec: 'A_OPUS', channels: 1, sampleRate: 48_000 },
  ];

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['negative', -50_000],
  ])('Q-1161 Q-1162 a %s Info duration is ignored; the last block decides', (_name, durationMs) => {
    expect(readWebm(webm({ durationMs, lastBlockMs: 95_000 }))).toEqual({
      docType: 'webm',
      tracks: TRACKS,
      durationMs: 95_000,
    });
    const problems = build(
      fixture(() => {}, { 'assets/route-clip.webm': webm({ durationMs, lastBlockMs: 95_000 }) }),
    ).problems;
    expect(problems).toEqual([
      'assets/route-clip.webm: clip duration 95.0 s is over the budget (under 90.0 s)',
    ]);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['negative', -50_000],
  ])(
    'Q-1161 a %s Info duration with no blocks is unknown and fails the build',
    (_name, durationMs) => {
      const bytes = webm({ durationMs, noBlocks: true });
      expect(readWebm(bytes)).toEqual({ docType: 'webm', tracks: TRACKS });
      expect(build(fixture(() => {}, { 'assets/route-clip.webm': bytes })).problems).toEqual([
        'assets/route-clip.webm: duration unknown',
      ]);
    },
  );

  it('Q-1161 Q-1162 a zero timecode scale is refused, so it cannot shrink a duration', () => {
    expect(readWebm(webm({ durationMs: 45_000, timecodeScale: 0 }))).toEqual({
      error: 'timecode scale 0 is not a positive number',
    });
  });

  it('Q-1162 CR-178 a clip whose Info duration is 90 s or more fails even when its blocks end sooner', () => {
    const bytes = webm({ durationMs: 90_000, lastBlockMs: 1_000 });
    expect(readWebm(bytes)).toMatchObject({ durationMs: 90_000 });
    expect(build(fixture(() => {}, { 'assets/route-clip.webm': bytes })).problems).toEqual([
      'assets/route-clip.webm: clip duration 90.0 s is over the budget (under 90.0 s)',
    ]);
  });

  it('WP-1006 AC2 clipProblems names missing tracks, an extra track and an unknown duration', () => {
    expect(
      clipProblems('c.webm', { docType: 'webm', tracks: [{ type: 17, codec: 'S_TEXT/UTF8' }] }),
    ).toEqual([
      'c.webm: has 0 video tracks; a clip has exactly one (VP9)',
      'c.webm: has 0 audio tracks; a clip has exactly one (Opus)',
      'c.webm: has a track of type 17; a clip holds one video and one audio track',
      'c.webm: duration unknown',
    ]);
  });
});

describe('AC6 size budget (Q-1162, CR-178)', () => {
  const ok = {
    html: { file: 'index.html', bytes: 10_000 },
    css: { file: 'styles.css', bytes: 5_000 },
    stills: [] as { file: string; bytes: number; themes: ('light' | 'dark')[] }[],
    clips: [] as { file: string; bytes: number; durationMs: number }[],
  };
  const still = (n: number, bytes: number, themes: ('light' | 'dark')[] = ['light', 'dark']) => ({
    file: `assets/s${n}.png`,
    bytes,
    themes,
  });
  const clip = (n: number, bytes: number, durationMs = 60_000) => ({
    file: `assets/c${n}.webm`,
    bytes,
    durationMs,
  });

  it('Q-1162 WP-1006 AC2 the budget constant holds the decided numbers, with CR-178 clip limits', () => {
    expect(LANDING_BUDGET).toEqual({
      htmlBytes: 60_000,
      cssBytes: 20_000,
      stillBytes: 300_000,
      stillsPerThemeBytes: 2_000_000,
      stillsPerTheme: 12,
      clips: 4,
      clipBytes: 6_000_000,
      clipMs: 90_000,
      clipsTotalBytes: 18_000_000,
    });
    expect(checkBudget(ok).problems).toEqual([]);
  });

  it('Q-1162 AC6 HTML and CSS over budget fail with the file and size', () => {
    const report = checkBudget({
      ...ok,
      html: { file: 'index.html', bytes: 60_000 },
      css: { file: 'styles.css', bytes: 20_001 },
    });
    expect(report.problems).toEqual([
      'index.html: HTML size 60.0 KB is over the budget (under 60.0 KB)',
      'styles.css: CSS size 20.0 KB is over the budget (under 20.0 KB)',
    ]);
  });

  it('Q-1162 AC6 a still over 300 KB fails with the file and its size (real build)', () => {
    const big = png(320, 180, [240, 240, 240], 310_000);
    const problems = build(fixture(() => {}, { 'assets/tour-light.png': big })).problems;
    expect(problems).toEqual([
      `assets/tour-light.png: still size ${(big.length / 1000).toFixed(1)} KB is over the budget (under 300.0 KB)`,
    ]);
  });

  it('Q-1162 AC6 stills over 2 MB or over 12 per theme fail with the theme and value', () => {
    const heavy = checkBudget({
      ...ok,
      stills: Array.from({ length: 7 }, (_, i) => still(i, 299_000, ['light'])),
    });
    expect(heavy.problems).toEqual([
      'light theme: stills total 2093.0 KB is over the budget (under 2000.0 KB)',
    ]);
    const many = checkBudget({
      ...ok,
      stills: Array.from({ length: 13 }, (_, i) => still(i, 1_000, ['dark'])),
    });
    expect(many.problems).toEqual(['dark theme: still count 13 is over the budget (under 13)']);
  });

  it('WP-1006 AC2 a fifth clip, a clip of 6 MB or 90 s and clips of 18 MB fail', () => {
    const five = checkBudget({ ...ok, clips: Array.from({ length: 5 }, (_, i) => clip(i, 1000)) });
    expect(five.problems).toEqual(['assets/c4.webm: clip count 5 is over the budget (under 5)']);
    const big = checkBudget({ ...ok, clips: [clip(0, 6_000_000)] });
    expect(big.problems).toEqual([
      'assets/c0.webm: clip size 6000.0 KB is over the budget (under 6000.0 KB)',
    ]);
    const long = checkBudget({ ...ok, clips: [clip(0, 1000, 90_500)] });
    expect(long.problems).toEqual([
      'assets/c0.webm: clip duration 90.5 s is over the budget (under 90.0 s)',
    ]);
    const total = checkBudget({
      ...ok,
      clips: Array.from({ length: 4 }, (_, i) => clip(i, 4_500_000)),
    });
    expect(total.problems).toEqual([
      'clips: clips total 18000.0 KB is over the budget (under 18000.0 KB)',
    ]);
    expect(checkBudget({ ...ok, clips: [clip(0, 5_999_999, 89_999)] }).problems).toEqual([]);
  });

  it('Q-1162 AC6 a clip duration that is not a finite, non-negative number fails the budget', () => {
    for (const durationMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(checkBudget({ ...ok, clips: [clip(0, 1000, durationMs)] }).problems).toEqual([
        expect.stringMatching(
          /^assets\/c0\.webm: clip duration .* is over the budget \(under 90\.0 s\)$/,
        ),
      ]);
    }
  });

  it('WP-1006 AC2 a clip of 90 seconds or 6 MB fails in the real build with its duration or size', () => {
    const long = build(
      fixture(() => {}, { 'assets/route-clip.webm': webm({ durationMs: 91_000 }) }),
    ).problems;
    expect(long).toEqual([
      'assets/route-clip.webm: clip duration 91.0 s is over the budget (under 90.0 s)',
    ]);
    const big = webm({ durationMs: 1000, padTo: 6_100_000 });
    const heavy = build(fixture(() => {}, { 'assets/route-clip.webm': big })).problems;
    expect(heavy).toEqual([
      `assets/route-clip.webm: clip size ${(big.length / 1000).toFixed(1)} KB is over the budget (under 6000.0 KB)`,
    ]);
  });

  it('Q-1162 AC6 the build reports each file, each clip duration and the totals per theme', () => {
    const report = build(fullFixture).report;
    expect(report).toContain('assets/route-clip.webm 0.3 KB, 4.0 s');
    expect(report).toContain('light theme: 3 stills, 1.8 KB');
    expect(report).toContain('dark theme: 3 stills, 1.8 KB');
    expect(report).toContain('assets/route-poster.png 0.6 KB (light, dark)');
  });
});

describe('AC8 no unbacked claim (Q-1092, REQ-WEB-021)', () => {
  it.each([
    ['production-ready', 'Spur is production-ready.', 'production-ready'],
    ['production ready', 'Spur is Production ready.', 'Production ready'],
    ['released', 'Spur was released last week.', 'released'],
    ['v1.0', 'Now at v1.0 for everyone.', 'v1.0'],
    ['generally available', 'Spur is generally available.', 'generally available'],
    ['GA', 'Spur is GA.', 'GA'],
  ])('REQ-WEB-021 AC8 the phrase %s fails with file and line', (label, sentence, matched) => {
    const dir = fixture(() => {}, { 'who.md': `Line one.\n\n${sentence}\n` });
    expect(build(dir).problems).toEqual([
      `who.md:3: release-status phrase "${label}" (Q-1092): "${matched}"`,
    ]);
  });

  it('REQ-WEB-021 AC8 a host outside RFC 2606 and an address outside the documentation ranges fail', () => {
    const dir = fixture(() => {}, {
      'who.md':
        'See [the site](https://spur.acme.io/docs).\n\nOr mail ops@acme.io from 10.1.2.3.\n',
    });
    expect(build(dir).problems).toEqual([
      'who.md:1: host name "spur.acme.io" is not an RFC 2606 name: "spur.acme.io"',
      'who.md:3: host name "acme.io" is not an RFC 2606 name: "acme.io"',
      'who.md:3: address 10.1.2.3 is outside the documentation ranges (RFC 5737): "10.1.2.3"',
    ]);
  });

  it('REQ-WEB-021 AC8 RFC 2606 names, documentation addresses and XML namespaces pass', () => {
    const text = [
      'https://docs.example.com/x and sftp://files.example.net, ops@partner.example.org',
      'host.test, a.example, mail@x.invalid, http://localhost:3000 and www.example.com',
      '192.0.2.10, 198.51.100.7 and 203.0.113.250; version 1.2.3.4.5 and 999.1.1.1 are not addresses',
      '<svg xmlns="http://www.w3.org/2000/svg">',
      'unreleased, gather, GAP',
    ].join('\n');
    expect(checkWording('a.md', text)).toEqual([]);
  });

  it('REQ-WEB-021 WP-911 review a placeholder in a URL does not hide the real host after it', () => {
    const text = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the point
      'https://${tenant}.realcorp.com/api and https://${tenant}.example.com/api',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the point
      'postgres://${user}@${host}:5432/db',
    ].join('\n');
    expect(checkWording('a.md', text).map((f) => f.text)).toEqual(['realcorp.com']);
  });

  it('REQ-WEB-021 AC8 the exceptions file is honoured, by text and optionally by file', () => {
    const dir = fixture(() => {}, {
      'who.md': 'Spur is GA.\n',
      'wording-exceptions.yaml':
        'exceptions:\n  - text: GA\n    file: who.md\n    reason: invented fixture wording\n',
    });
    expect(build(dir).problems).toEqual([]);
    const elsewhere = fixture(() => {}, {
      'who.md': 'Spur is GA.\n',
      'wording-exceptions.yaml':
        'exceptions:\n  - text: GA\n    file: other.md\n    reason: another file\n',
    });
    expect(build(elsewhere).problems).toEqual([
      'who.md:1: release-status phrase "GA" (Q-1092): "GA"',
    ]);
  });

  it('REQ-WEB-021 AC8 an exception without a reason, or a malformed file, fails', () => {
    expect(parseExceptions('exceptions:\n  - text: GA\n', 'w.yaml').problems).toEqual([
      expect.stringMatching(/^w\.yaml: exceptions\.0\.reason: /),
    ]);
    expect(parseExceptions('[', 'w.yaml').problems[0]).toMatch(/^w\.yaml: not valid YAML/);
    expect(parseExceptions('', 'w.yaml')).toEqual({ exceptions: [], problems: [] });
    const dir = fixture(() => {}, { 'wording-exceptions.yaml': 'exceptions:\n  - text: GA\n' });
    expect(build(dir).problems).toEqual([
      expect.stringMatching(/^wording-exceptions\.yaml: exceptions\.0\.reason: /),
    ]);
  });

  it('REQ-WEB-021 AC8 SVG assets are scanned, and the page built from a source repeats no finding', () => {
    const titled = fixture((y) => {
      y.title = 'Spur v1.0';
    });
    expect(build(titled).problems).toEqual([
      'landing.yaml:1: release-status phrase "v1.0" (Q-1092): "v1.0"',
    ]);
    const svg = readFileSync(join(fullFixture, 'assets/how-it-works.svg'), 'utf8').replace(
      'How Spur works',
      'Spur, released',
    );
    expect(build(fixture(() => {}, { 'assets/how-it-works.svg': svg })).problems).toEqual([
      'assets/how-it-works.svg:2: release-status phrase "released" (Q-1092): "released"',
    ]);
  });
});

describe('WP-901b no planning ids on the public page', () => {
  it('REQ-WEB-021 the landing page names no work package, question or change request', () => {
    const page = html(landingDir);
    expect(page.match(/\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/g)).toBeNull();
  });

  it('REQ-WEB-021 a planning id in the page text fails the build with file and line', () => {
    const dir = fixture(() => {}, { 'who.md': 'Written in WP-1003, see Q-1161 and CR-12.\n' });
    expect(build(dir).problems).toEqual([
      expect.stringMatching(/^index\.html:\d+: planning id "WP-1003" on the public page$/),
      expect.stringMatching(/^index\.html:\d+: planning id "Q-1161" on the public page$/),
      expect.stringMatching(/^index\.html:\d+: planning id "CR-12" on the public page$/),
    ]);
  });
});

describe('AC9 the guide is unchanged', () => {
  it('WP-901 AC1 the guide build writes no landing file and keeps its stylesheet', async () => {
    const site = buildSite(guideDir);
    expect(
      [...site.files.keys()].some((p) => p.includes('landing') || p.startsWith('assets/')),
    ).toBe(false);
    const { STYLESHEET } = await import('../src/layout.ts');
    expect(site.files.get('styles.css')).toBe(STYLESHEET);
    const landingCss = build(landingDir).files.get('styles.css')?.toString() ?? '';
    expect(landingCss.startsWith(STYLESHEET)).toBe(true);
  });
});
