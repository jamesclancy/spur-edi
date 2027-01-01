import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { type RenderedPage, renderPage } from '../render.ts';
import type { PageIndexEntry } from '../site.ts';
import { type ClipUse, checkBudget, type StillUse } from './budget.ts';
import { captionProblems } from './captions.ts';
import { pngSize, type Size, svgProblems, svgSize, svgTitleDesc } from './images.ts';
import {
  NARRATION_DIR,
  type Narration,
  narrationFile,
  narrationSha256,
  narrationTextProblems,
  parseNarration,
  stepText,
  unclaimedSentences,
} from './narration.ts';
import { checkShotsManifest, SHOTS_MANIFEST, type ShotsManifest } from './shots-manifest.ts';
import { type Block, type LandingSource, parseLanding } from './source.ts';
import { LANDING_STYLESHEET, landingPage, type RenderedBlock } from './template.ts';
import { clipProblems, readWebm } from './webm.ts';
import { checkWording, parseExceptions, type WordingException } from './wording.ts';

/** The guide sits beside the landing page: `/welcome` and `/docs` (Q-1160). */
export const GUIDE_PREFIX = '../docs/';
export const SOURCE_FILE = 'landing.yaml';
export const EXCEPTIONS_FILE = 'wording-exceptions.yaml';
export const ASSETS_DIR = 'assets';
export const CLAIMS_FILE = 'claims.yaml';

export interface LinkNote {
  source: string;
  line: number;
  target: string;
}

export interface LandingBuild {
  /** Output files by path relative to `dist-landing/`, in a stable order, manifest last. */
  files: Map<string, Buffer>;
  /** Each file's size, each clip's duration and the totals per theme. */
  report: string[];
  externalLinks: LinkNote[];
  /** Anything here fails the build. */
  problems: string[];
}

interface Asset {
  name: string;
  bytes: Buffer;
}

const fail = (problems: string[]): LandingBuild => ({
  files: new Map(),
  report: [],
  externalLinks: [],
  problems,
});

/** Every file under `dir`, by its path relative to `dir` with `/` between folders. */
function listAssets(dir: string, prefix = ''): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  if (!existsSync(dir)) return assets;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      for (const [sub, asset] of listAssets(join(dir, entry.name), `${name}/`)) {
        assets.set(sub, asset);
      }
    } else if (entry.isFile()) {
      assets.set(name, { name, bytes: readFileSync(join(dir, entry.name)) });
    }
  }
  return assets;
}

class Context {
  readonly problems: string[] = [];
  readonly used = new Set<string>();
  readonly stills: StillUse[] = [];
  readonly clips: ClipUse[] = [];
  readonly externalLinks: LinkNote[] = [];
  readonly fragments: { label: string; page: RenderedPage; key: string; markdown: string }[] = [];
  readonly sourceDir: string;
  readonly assets: Map<string, Asset>;
  /** The generated images and clips (WP-1002), when the manifest parses. */
  readonly shots?: ShotsManifest;
  /** The clips' narration (WP-1006) by clip id, with each file's text. */
  readonly narrations = new Map<string, { narration: Narration; text: string }>();
  /** Output names that differ from the source asset's: the clips' content-hashed names. */
  readonly outputNames = new Map<string, string>();

  constructor(sourceDir: string) {
    this.sourceDir = sourceDir;
    this.assets = listAssets(join(sourceDir, ASSETS_DIR));
    const checked = checkShotsManifest(
      new Map([...this.assets].map(([name, asset]) => [name, asset.bytes])),
    );
    this.problems.push(...checked.problems);
    if (checked.manifest !== undefined) this.shots = checked.manifest;
    // The manifest is build input, not a page asset: it is neither referenced nor copied.
    this.assets.delete(SHOTS_MANIFEST);
    this.loadNarration();
  }

  /**
   * WP-1006 deliverable 7: every narration file parses, passes the page text checks, has each
   * sentence in the claims register, and matches the manifest's hash; every clip has one.
   */
  private loadNarration() {
    const dir = join(this.sourceDir, NARRATION_DIR);
    const files = existsSync(dir)
      ? readdirSync(dir)
          .filter((name) => name.endsWith('.yaml') && name !== 'lexicon.yaml')
          .sort()
      : [];
    const claimsPath = join(this.sourceDir, CLAIMS_FILE);
    const claims = new Set<string>(
      existsSync(claimsPath)
        ? (
            (parse(readFileSync(claimsPath, 'utf8')) as { claims?: { text?: unknown }[] } | null)
              ?.claims ?? []
          ).map((claim) =>
            String(claim.text ?? '')
              .replace(/\s+/g, ' ')
              .trim(),
          )
        : [],
    );
    for (const name of files) {
      const file = `${NARRATION_DIR}/${name}`;
      const text = readFileSync(join(dir, name), 'utf8');
      const parsed = parseNarration(text, file);
      this.problems.push(...parsed.problems);
      if (parsed.narration === undefined) continue;
      this.problems.push(...narrationTextProblems(file, parsed.narration));
      this.problems.push(...unclaimedSentences(file, parsed.narration, claims));
      this.narrations.set(parsed.narration.clip, { narration: parsed.narration, text });
    }
    for (const clip of this.shots?.clips ?? []) {
      const found = this.narrations.get(clip.id);
      if (found === undefined) {
        this.problems.push(
          `${ASSETS_DIR}/${clip.file}: no narration file ${narrationFile(clip.id)}`,
        );
        continue;
      }
      if (narrationSha256(found.text) !== clip.narration.sha256) {
        this.problems.push(
          `${narrationFile(clip.id)}: stale; its SHA-256 differs from the one ${ASSETS_DIR}/${SHOTS_MANIFEST} recorded for ${clip.file}; rerun pnpm landing:clips`,
        );
      }
      const steps = found.narration.lines.map(stepText);
      if (JSON.stringify(steps) !== JSON.stringify(clip.steps)) {
        this.problems.push(
          `${ASSETS_DIR}/${SHOTS_MANIFEST}: ${clip.id}: its steps are not the first sentences of ${narrationFile(clip.id)}'s lines`,
        );
      }
    }
  }

  /**
   * The landing source uses the text the capture script recorded for a generated file (WP-1002
   * AC6): an image's alt text, a clip's caption and steps.
   */
  sameAsManifest(
    key: string,
    file: string,
    what: 'alt text' | 'caption' | 'steps',
    actual: unknown,
  ) {
    const image = this.shots?.images.find((entry) => entry.file === file);
    const clip = this.shots?.clips.find((entry) => entry.file === file);
    const wanted =
      what === 'alt text' ? image?.alt : what === 'caption' ? clip?.caption : clip?.steps;
    if (wanted === undefined || JSON.stringify(wanted) === JSON.stringify(actual)) return;
    this.problems.push(
      `${SOURCE_FILE}: ${key}: use the ${what} of ${file} in ${ASSETS_DIR}/${SHOTS_MANIFEST}: ${JSON.stringify(wanted)}`,
    );
  }

  asset(key: string, name: string): Asset | undefined {
    const asset = this.assets.get(name);
    if (asset === undefined) {
      this.problems.push(`${SOURCE_FILE}: ${key}: missing asset ${ASSETS_DIR}/${name}`);
      return undefined;
    }
    this.used.add(name);
    return asset;
  }

  /** A PNG or SVG still: its size, after the SVG safety check. */
  still(key: string, name: string): { asset: Asset; size: Size } | undefined {
    const asset = this.asset(key, name);
    if (asset === undefined) return undefined;
    const file = `${ASSETS_DIR}/${name}`;
    if (name.endsWith('.svg')) {
      const svg = asset.bytes.toString('utf8');
      const unsafe = svgProblems(file, svg);
      this.problems.push(...unsafe);
      const size = svgSize(svg);
      if (size === undefined) this.problems.push(`${file}: SVG has no width and height or viewBox`);
      return unsafe.length === 0 && size !== undefined ? { asset, size } : undefined;
    }
    const size = pngSize(asset.bytes);
    if (size === undefined) {
      this.problems.push(`${file}: not a PNG file`);
      return undefined;
    }
    return { asset, size };
  }
}

function renderText(ctx: Context, label: string, key: string, markdown: string): RenderedBlock {
  const page = renderPage(label, markdown, { fragment: true, pageHrefPrefix: GUIDE_PREFIX });
  if (page.headings.length > 0) {
    ctx.problems.push(
      `${label}: ${key}: headings are not allowed in landing text; each part has its own h2`,
    );
  }
  ctx.problems.push(...page.problems);
  ctx.fragments.push({ label, page, key, markdown });
  return { kind: 'html', html: page.body };
}

function renderBlock(ctx: Context, block: Block): RenderedBlock | undefined {
  switch (block.kind) {
    case 'text':
      return renderText(ctx, SOURCE_FILE, block.key, block.text);
    case 'markdown': {
      const file = join(ctx.sourceDir, block.file);
      if (!existsSync(file)) {
        ctx.problems.push(`${SOURCE_FILE}: ${block.key}.markdown: missing file ${block.file}`);
        return undefined;
      }
      return renderText(ctx, block.file, block.key, readFileSync(file, 'utf8'));
    }
    case 'image': {
      const { image, key } = block;
      const light = ctx.still(`${key}.image.light`, image.light);
      const dark = ctx.still(`${key}.image.dark`, image.dark);
      for (const file of [image.light, image.dark]) {
        ctx.sameAsManifest(`${key}.image.alt`, file, 'alt text', image.alt);
      }
      if (light === undefined || dark === undefined) return undefined;
      if (light.size.width !== dark.size.width || light.size.height !== dark.size.height) {
        ctx.problems.push(
          `${SOURCE_FILE}: ${key}.image: light and dark sides differ in size (${light.size.width}x${light.size.height}, ${dark.size.width}x${dark.size.height})`,
        );
      }
      ctx.stills.push(
        {
          file: `${ASSETS_DIR}/${image.light}`,
          bytes: light.asset.bytes.length,
          themes: ['light'],
        },
        { file: `${ASSETS_DIR}/${image.dark}`, bytes: dark.asset.bytes.length, themes: ['dark'] },
      );
      const rendered: RenderedBlock = {
        kind: 'image',
        light: image.light,
        dark: image.dark,
        size: light.size,
        alt: image.alt,
      };
      if (image.caption !== undefined) rendered.caption = image.caption;
      return rendered;
    }
    case 'diagram': {
      const { diagram, key } = block;
      const still = ctx.still(`${key}.diagram.file`, diagram.file);
      if (still === undefined) return undefined;
      const { title, desc } = svgTitleDesc(still.asset.bytes.toString('utf8'));
      if (title === undefined || desc === undefined) {
        ctx.problems.push(`${ASSETS_DIR}/${diagram.file}: the diagram needs a title and a desc`);
        return undefined;
      }
      ctx.stills.push({
        file: `${ASSETS_DIR}/${diagram.file}`,
        bytes: still.asset.bytes.length,
        themes: ['light', 'dark'],
      });
      const rendered: RenderedBlock = {
        kind: 'diagram',
        file: diagram.file,
        size: still.size,
        title,
        desc,
      };
      if (diagram.caption !== undefined) rendered.caption = diagram.caption;
      return rendered;
    }
    case 'clip': {
      const { clip, key } = block;
      const poster = ctx.still(`${key}.clip.poster`, clip.poster);
      const video = ctx.asset(`${key}.clip.file`, clip.file);
      ctx.sameAsManifest(`${key}.clip.caption`, clip.file, 'caption', clip.caption);
      ctx.sameAsManifest(`${key}.clip.steps`, clip.file, 'steps', clip.steps);
      if (video === undefined || poster === undefined) return undefined;
      const file = `${ASSETS_DIR}/${clip.file}`;
      const info = readWebm(video.bytes);
      const problems = clipProblems(file, info);
      ctx.problems.push(...problems);
      // WP-1006 AC3: the caption track beside the clip follows its narration word for word.
      const id = clip.file.replace(/^(?:clips\/)?(.*)\.webm$/, '$1');
      const captions = clip.file.replace(/\.webm$/, '.vtt');
      const vtt = ctx.asset(`${key}.clip.file`, captions);
      const narration = ctx.narrations.get(id)?.narration;
      if (narration === undefined) {
        ctx.problems.push(`${SOURCE_FILE}: ${key}.clip: no narration ${narrationFile(id)}`);
      } else if (vtt !== undefined) {
        ctx.problems.push(
          ...captionProblems(`${ASSETS_DIR}/${captions}`, vtt.bytes.toString('utf8'), narration),
        );
      }
      if (problems.length > 0 || 'error' in info || narration === undefined || vtt === undefined) {
        return undefined;
      }
      ctx.stills.push({
        file: `${ASSETS_DIR}/${clip.poster}`,
        bytes: poster.asset.bytes.length,
        themes: ['light', 'dark'],
      });
      ctx.clips.push({ file, bytes: video.bytes.length, durationMs: info.durationMs ?? 0 });
      // Q-1259: served as a static file under a content-hashed name, so it caches as immutable.
      const hashed = clip.file.replace(/\.webm$/, `.${sha256(video.bytes).slice(0, 12)}.webm`);
      ctx.outputNames.set(clip.file, hashed);
      return {
        kind: 'clip',
        file: hashed,
        poster: clip.poster,
        captions,
        size: poster.size,
        caption: clip.caption,
        steps: clip.steps,
        transcript: narration.lines.map((line) => line.say),
      };
    }
  }
}

function checkLinks(ctx: Context, guide: readonly PageIndexEntry[], headings: Set<string>): void {
  const pages = new Map(guide.map((page) => [page.source, page]));
  for (const { label, page, key } of ctx.fragments) {
    const broken = (line: number, target: string, reason: string) =>
      ctx.problems.push(`${label}:${line}: ${key}: broken link "${target}": ${reason}`);
    for (const link of page.links) {
      if (link.kind === 'invalid') broken(link.line, link.target, link.reason);
      if (link.kind === 'dropped') broken(link.line, link.target, 'scheme not allowed');
      if (link.kind === 'external') {
        ctx.externalLinks.push({ source: label, line: link.line, target: link.target });
      }
      if (link.kind === 'anchor' && !headings.has(link.anchor)) {
        broken(
          link.line,
          link.target,
          `no heading with anchor #${link.anchor} on the landing page`,
        );
      }
      if (link.kind === 'page') {
        const target = pages.get(link.path);
        if (target === undefined)
          broken(
            link.line,
            link.target,
            `no guide page ${link.path} (it does not exist or is still planned)`,
          );
        else if (
          link.anchor !== undefined &&
          link.anchor !== '' &&
          !target.anchors.includes(link.anchor)
        ) {
          broken(link.line, link.target, `no heading with anchor #${link.anchor} in ${link.path}`);
        }
      }
    }
  }
}

function wordingProblems(ctx: Context, files: Map<string, string>): string[] {
  const exceptionsPath = join(ctx.sourceDir, EXCEPTIONS_FILE);
  let exceptions: WordingException[] = [];
  const problems: string[] = [];
  if (existsSync(exceptionsPath)) {
    const parsed = parseExceptions(readFileSync(exceptionsPath, 'utf8'), EXCEPTIONS_FILE);
    exceptions = parsed.exceptions;
    problems.push(...parsed.problems);
  }
  // The output is checked too, for text the template adds; a finding already reported in a
  // source, or allowed there by an exception, is not repeated for the page built from it.
  const reported = new Set(exceptions.map((e) => e.text));
  for (const [file, content] of files) {
    const output = file === 'index.html';
    for (const finding of checkWording(file, content, exceptions)) {
      if (output && reported.has(finding.text)) continue;
      reported.add(finding.text);
      problems.push(`${finding.file}:${finding.line}: ${finding.reason}: "${finding.text}"`);
    }
  }
  return problems;
}

/**
 * The public page names no work package, question or change request (as WP-901b requires of the
 * guide): those ids belong to the build, not to readers. Source comments may still cite them.
 */
const PLANNING_ID = /\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/g;

function planningIds(html: string): string[] {
  return html
    .split('\n')
    .flatMap((line, index) =>
      [...line.matchAll(PLANNING_ID)].map(
        (m) => `index.html:${index + 1}: planning id "${m[0]}" on the public page`,
      ),
    );
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Builds the landing page in memory from `sourceDir` against the guide's page index. */
export function buildLanding(sourceDir: string, guide: readonly PageIndexEntry[]): LandingBuild {
  const sourcePath = join(sourceDir, SOURCE_FILE);
  if (!existsSync(sourcePath)) return fail([`${SOURCE_FILE}: missing`]);
  const yamlText = readFileSync(sourcePath, 'utf8');
  const parsed = parseLanding(yamlText, SOURCE_FILE);
  if (parsed.source === undefined) return fail(parsed.problems);
  const source: LandingSource = parsed.source;
  const ctx = new Context(sourceDir);

  const parts = source.parts.map((part) => ({
    id: part.id,
    title: part.title,
    blocks: part.blocks
      .map((block) => renderBlock(ctx, block))
      .filter((block): block is RenderedBlock => block !== undefined),
  }));
  checkLinks(ctx, guide, new Set(source.parts.map((part) => part.id)));

  for (const name of [...ctx.assets.keys()].sort()) {
    if (!ctx.used.has(name))
      ctx.problems.push(`${ASSETS_DIR}/${name}: asset is not referenced by ${SOURCE_FILE}`);
  }
  const guideHome = guide.find((page) => page.source === 'index.md');
  if (guideHome === undefined) ctx.problems.push('guide index: no guide home page index.md');

  const html = landingPage({
    title: source.title,
    summary: source.summary,
    guideHome: `${GUIDE_PREFIX}${guideHome?.path ?? 'index.html'}`,
    parts,
  });

  const texts = new Map<string, string>([[SOURCE_FILE, yamlText]]);
  for (const { label, markdown } of ctx.fragments) {
    if (label !== SOURCE_FILE) texts.set(label, markdown);
  }
  for (const name of [...ctx.used].sort()) {
    if (name.endsWith('.svg'))
      texts.set(`${ASSETS_DIR}/${name}`, ctx.assets.get(name)?.bytes.toString('utf8') ?? '');
  }
  for (const [id, { text }] of ctx.narrations) texts.set(narrationFile(id), text);
  texts.set('index.html', html);
  ctx.problems.push(...wordingProblems(ctx, texts));
  ctx.problems.push(...planningIds(html));

  const files = new Map<string, Buffer>();
  files.set('index.html', Buffer.from(html));
  files.set('styles.css', Buffer.from(LANDING_STYLESHEET));
  for (const name of [...ctx.used].sort()) {
    const asset = ctx.assets.get(name);
    if (asset !== undefined)
      files.set(`${ASSETS_DIR}/${ctx.outputNames.get(name) ?? name}`, asset.bytes);
  }

  const budget = checkBudget({
    html: { file: 'index.html', bytes: files.get('index.html')?.length ?? 0 },
    css: { file: 'styles.css', bytes: files.get('styles.css')?.length ?? 0 },
    stills: ctx.stills,
    clips: ctx.clips,
  });
  ctx.problems.push(...budget.problems);

  const manifest = {
    files: [...files].map(([path, bytes]) => ({
      path,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })),
  };
  files.set('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  return {
    files,
    report: budget.lines,
    externalLinks: ctx.externalLinks,
    problems: ctx.problems,
  };
}

/** Replaces `outDir` with the built files. */
export function writeLanding(build: LandingBuild, outDir: string): void {
  rmSync(outDir, { recursive: true, force: true });
  for (const [path, bytes] of build.files) {
    const file = join(outDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
}

/** Reads the guide's `dist/index.json` (WP-901). */
export function readGuideIndex(path: string): { pages: PageIndexEntry[] } | { problem: string } {
  if (!existsSync(path)) return { problem: `${path}: missing; run pnpm docs:build first` };
  try {
    const index = JSON.parse(readFileSync(path, 'utf8')) as { pages?: PageIndexEntry[] };
    if (!Array.isArray(index.pages)) return { problem: `${path}: no pages list` };
    return { pages: index.pages };
  } catch (error) {
    return { problem: `${path}: not valid JSON: ${(error as Error).message}` };
  }
}
