import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { layoutPage, STYLESHEET } from './layout.ts';
import { type Nav, navPages, parseNav } from './nav.ts';
import { type RenderedPage, renderPage } from './render.ts';

/**
 * One entry of `dist/index.json`: WP-910 tests console help links against it. `anchors` holds the
 * heading slugs and the explicit table cell anchors of the generated reference (WP-903).
 */
export interface PageIndexEntry {
  path: string;
  source: string;
  title: string;
  anchors: string[];
}

export interface LinkNote {
  source: string;
  line: number;
  target: string;
}

export interface SiteIndex {
  pages: PageIndexEntry[];
  externalLinks: LinkNote[];
}

export interface SiteBuild {
  /** Output files by path relative to the site root, in a stable order. */
  files: Map<string, string>;
  index: SiteIndex;
  /** Links with a scheme that is not allowed; they render as plain text. */
  droppedLinks: LinkNote[];
  /** Anything here fails the build. */
  problems: string[];
}

/** Every `.md` file under the guide root, as sorted forward-slash paths. */
export function listGuidePages(guideDir: string): string[] {
  return readdirSync(guideDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(guideDir.length + 1)
        .split(sep)
        .join('/'),
    )
    .sort();
}

function checkLinks(page: RenderedPage, pages: ReadonlyMap<string, RenderedPage>): string[] {
  const problems: string[] = [];
  const broken = (line: number, target: string, reason: string) =>
    problems.push(`${page.source}:${line}: broken link "${target}": ${reason}`);
  const hasAnchor = (target: RenderedPage, anchor: string) => target.anchors.includes(anchor);
  for (const link of page.links) {
    if (link.kind === 'invalid') broken(link.line, link.target, link.reason);
    if (link.kind === 'anchor' && !hasAnchor(page, link.anchor)) {
      broken(link.line, link.target, `no heading with anchor #${link.anchor} in ${page.source}`);
    }
    if (link.kind === 'page') {
      const target = pages.get(link.path);
      if (target === undefined) {
        broken(link.line, link.target, `no guide page ${link.path}`);
      } else if (
        link.anchor !== undefined &&
        link.anchor !== '' &&
        !hasAnchor(target, link.anchor)
      ) {
        broken(link.line, link.target, `no heading with anchor #${link.anchor} in ${link.path}`);
      }
    }
  }
  return problems;
}

/** Renders the guide in memory: pages, stylesheet and index, plus every problem found. */
export function buildSite(guideDir: string): SiteBuild {
  const files = new Map<string, string>();
  const empty: SiteBuild = {
    files,
    index: { pages: [], externalLinks: [] },
    droppedLinks: [],
    problems: [],
  };
  const navFile = join(guideDir, 'nav.yaml');
  if (!existsSync(navFile)) return { ...empty, problems: ['nav.yaml: missing'] };
  const { nav, problems } = parseNav(readFileSync(navFile, 'utf8'));
  if (nav === undefined) return { ...empty, problems };

  const listed = navPages(nav);
  const onDisk = listGuidePages(guideDir);
  for (const page of onDisk) {
    if (!listed.includes(page)) problems.push(`${page}: page is not in nav.yaml`);
  }
  for (const page of listed) {
    if (!onDisk.includes(page)) problems.push(`nav.yaml: ${page} has no page`);
  }

  const rendered = new Map<string, RenderedPage>();
  for (const source of listed) {
    if (!onDisk.includes(source)) continue;
    const page = renderPage(source, readFileSync(join(guideDir, source), 'utf8'));
    rendered.set(source, page);
    problems.push(...page.problems);
  }
  const droppedLinks: LinkNote[] = [];
  const externalLinks: LinkNote[] = [];
  for (const page of rendered.values()) {
    problems.push(...checkLinks(page, rendered));
    for (const link of page.links) {
      const note = { source: page.source, line: link.line, target: link.target };
      if (link.kind === 'external') externalLinks.push(note);
      if (link.kind === 'dropped') droppedLinks.push(note);
    }
  }

  const titles = new Map([...rendered].map(([source, page]) => [source, page.title]));
  for (const page of rendered.values()) {
    files.set(page.output, layoutPage({ nav, titles, ...page }));
  }
  files.set('styles.css', STYLESHEET);
  const index: SiteIndex = {
    pages: [...rendered.values()].map((page) => ({
      path: page.output,
      source: page.source,
      title: page.title,
      anchors: page.anchors,
    })),
    externalLinks,
  };
  files.set('index.json', `${JSON.stringify(index, null, 2)}\n`);
  return { files, index, droppedLinks, problems };
}

/** Replaces `outDir` with the built files. */
export function writeSite(build: SiteBuild, outDir: string): void {
  rmSync(outDir, { recursive: true, force: true });
  for (const [path, content] of build.files) {
    const file = join(outDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

export type { Nav };
