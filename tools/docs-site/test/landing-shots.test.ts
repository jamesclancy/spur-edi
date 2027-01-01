import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { buildLanding } from '../src/landing/build.ts';
import {
  checkShotsManifest,
  clipMetadataProblems,
  pngChunks,
  pngMetadataChunks,
  SHOTS_MANIFEST,
  type ShotsManifest,
} from '../src/landing/shots-manifest.ts';
import { readWebm } from '../src/landing/webm.ts';
import { buildSite } from '../src/site.ts';
import { png, webm } from './landing/bytes.ts';

// WP-1002 deliverable 5: the landing build's manifest check over assets/shots/ and assets/clips/.
// Every image, clip and poster there comes from `pnpm landing:shots` and is in its manifest with
// the same size and SHA-256; a file added or edited by hand fails the build.

const fullFixture = fileURLToPath(new URL('./fixtures/landing/full', import.meta.url));
const landingDir = fileURLToPath(new URL('../../../docs/landing', import.meta.url));
const guide = buildSite(fileURLToPath(new URL('../../../docs/guide', import.meta.url))).index.pages;

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const COMMIT = 'a'.repeat(40);
const ALT = 'The Outbound list with two invented kit files and their acknowledgement states';
const CAPTION = 'Tracking a kit document.';
const STEPS = ['Open the Inbound list.', 'Open the trace of the kit file.'];

const LIGHT = png(64, 40, [240, 240, 240]);
const DARK = png(64, 40, [20, 20, 20]);
const CLIP = webm({ durationMs: 8000, lastBlockMs: 8000, apps: ['Lavf', 'Lavf'] });
const POSTER = png(64, 40, [200, 200, 200]);

function manifestFor(files: Record<string, Buffer>): ShotsManifest {
  const at = (name: string) => {
    const bytes = files[name];
    if (bytes === undefined) throw new Error(`no ${name}`);
    return { bytes: bytes.length, sha256: sha256(bytes) };
  };
  const common = {
    route: '/t/{tenant}/outbound',
    viewport: { width: 64, height: 40 },
    role: 'admin' as const,
    kitVersion: '1',
    commit: COMMIT,
    capturedAt: '2027-01-01T08:27:00.000Z',
  };
  return {
    images: (['light', 'dark'] as const).map((theme) => ({
      id: 'outbound',
      file: `shots/outbound-${theme}.png`,
      theme,
      ...common,
      ...at(`shots/outbound-${theme}.png`),
      alt: ALT,
    })),
    clips: [
      {
        id: 'track',
        file: 'clips/track.webm',
        theme: 'light',
        ...common,
        route: '/t/{tenant}/inbound',
        ...at('clips/track.webm'),
        durationMs: 8000,
        codec: 'V_VP8',
        audio: 'none',
        poster: { file: 'clips/track-poster.png', ...at('clips/track-poster.png') },
        caption: CAPTION,
        steps: STEPS,
      },
    ],
  };
}

const SHOT_FILES = {
  'shots/outbound-light.png': LIGHT,
  'shots/outbound-dark.png': DARK,
  'clips/track.webm': CLIP,
  'clips/track-poster.png': POSTER,
};

type Yaml = { parts: { id: string; blocks: Record<string, unknown>[] }[] };

/**
 * The full fixture plus a generated set under assets/shots and assets/clips, referenced from the
 * feature tour. `files` overrides or removes (null) asset files after the manifest is written.
 */
function shotsFixture(
  options: {
    files?: Record<string, Buffer | null>;
    manifest?: (m: ShotsManifest) => unknown;
    yaml?: (y: Yaml) => void;
  } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'landing-shots-'));
  temps.push(dir);
  cpSync(fullFixture, dir, { recursive: true });
  const yaml = parse(readFileSync(join(dir, 'landing.yaml'), 'utf8')) as Yaml;
  const tour = yaml.parts[2];
  if (tour === undefined) throw new Error('no feature tour');
  tour.blocks.push(
    {
      image: {
        light: 'shots/outbound-light.png',
        dark: 'shots/outbound-dark.png',
        alt: ALT,
      },
    },
    {
      clip: {
        file: 'clips/track.webm',
        poster: 'clips/track-poster.png',
        caption: CAPTION,
        steps: STEPS,
      },
    },
  );
  options.yaml?.(yaml);
  writeFileSync(join(dir, 'landing.yaml'), stringify(yaml));
  const manifest = manifestFor(SHOT_FILES);
  const written = options.manifest === undefined ? manifest : options.manifest(manifest);
  const write = (name: string, bytes: Buffer | string) => {
    const file = join(dir, 'assets', name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  for (const [name, bytes] of Object.entries(SHOT_FILES)) write(name, bytes);
  if (written !== undefined) write(SHOTS_MANIFEST, `${JSON.stringify(written, null, 2)}\n`);
  for (const [name, bytes] of Object.entries(options.files ?? {})) {
    if (bytes === null) rmSync(join(dir, 'assets', name));
    else write(name, bytes);
  }
  return dir;
}

const problemsOf = (dir: string) => buildLanding(dir, guide).problems;

describe('WP-1002 AC2 the manifest check (REQ-WEB-020)', () => {
  it('REQ-WEB-020 WP-1002 AC2 a generated set that matches its manifest builds, in subfolders', () => {
    const result = buildLanding(shotsFixture(), guide);
    expect(result.problems).toEqual([]);
    expect([...result.files.keys()]).toEqual(
      expect.arrayContaining([
        'assets/shots/outbound-light.png',
        'assets/shots/outbound-dark.png',
        'assets/clips/track.webm',
        'assets/clips/track-poster.png',
      ]),
    );
    expect(result.files.has(`assets/${SHOTS_MANIFEST}`)).toBe(false);
    const html = result.files.get('index.html')?.toString('utf8') ?? '';
    expect(html).toContain('src="assets/shots/outbound-light.png"');
    expect(html).toContain('srcset="assets/shots/outbound-dark.png"');
    expect(html).toContain('poster="assets/clips/track-poster.png"');
  });

  it('REQ-WEB-020 WP-1002 AC2 a fixture PNG absent from the manifest fails the build', () => {
    const extra = png(64, 40, [1, 2, 3]);
    const dir = shotsFixture({
      files: { 'shots/extra-light.png': extra },
      yaml: (y) =>
        y.parts[2]?.blocks.push({
          image: { light: 'shots/extra-light.png', dark: 'shots/outbound-dark.png', alt: 'x y' },
        }),
    });
    expect(problemsOf(dir)).toContain(
      'assets/shots/extra-light.png: not in assets/shots/manifest.json; images and clips come from pnpm landing:shots',
    );
  });

  it('REQ-WEB-020 WP-1002 AC2 a fixture WebM absent from the manifest fails, referenced or not', () => {
    const dir = shotsFixture({ files: { 'clips/extra.webm': webm() } });
    expect(problemsOf(dir)).toEqual(
      expect.arrayContaining([
        'assets/clips/extra.webm: not in assets/shots/manifest.json; images and clips come from pnpm landing:shots',
        'assets/clips/extra.webm: asset is not referenced by landing.yaml',
      ]),
    );
  });

  it('REQ-WEB-020 WP-1002 AC2 a PNG or WebM whose bytes differ from its hash fails the build', () => {
    const edited = png(64, 40, [241, 240, 240]);
    const dir = shotsFixture({
      files: {
        'shots/outbound-light.png': edited,
        'clips/track.webm': webm({ durationMs: 8000, lastBlockMs: 7000 }),
      },
    });
    const problems = problemsOf(dir);
    expect(problems).toContain(
      'assets/shots/outbound-light.png: its bytes differ from the SHA-256 in assets/shots/manifest.json (edited by hand?); rerun pnpm landing:shots',
    );
    expect(problems).toContain(
      'assets/clips/track.webm: its bytes differ from the SHA-256 in assets/shots/manifest.json (edited by hand?); rerun pnpm landing:shots',
    );
  });

  it('REQ-WEB-020 WP-1002 AC2 a size that differs from the manifest fails even with the same hash', () => {
    const dir = shotsFixture({
      manifest: (m) => {
        const [first] = m.images;
        if (first) first.bytes += 1;
        return m;
      },
    });
    expect(problemsOf(dir)).toContain(
      `assets/shots/outbound-light.png: ${LIGHT.length} bytes, but assets/shots/manifest.json says ${LIGHT.length + 1}`,
    );
  });

  it('REQ-WEB-020 WP-1002 AC2 a manifest entry without a file fails the build', () => {
    const dir = shotsFixture({
      files: { 'clips/track-poster.png': null },
      yaml: (y) => {
        const tour = y.parts[2];
        if (tour) tour.blocks = tour.blocks.filter((b) => !('clip' in b));
      },
    });
    const problems = problemsOf(dir);
    expect(problems).toContain(
      'assets/shots/manifest.json: clips/track-poster.png is listed but has no file',
    );
  });

  it('REQ-WEB-020 WP-1002 AC2 generated files without any manifest fail, one problem per file', () => {
    const dir = shotsFixture({ manifest: () => undefined });
    const problems = problemsOf(dir);
    for (const name of Object.keys(SHOT_FILES)) {
      expect(problems).toContain(
        `assets/${name}: not in assets/shots/manifest.json; images and clips come from pnpm landing:shots`,
      );
    }
  });

  it('REQ-WEB-020 WP-1002 AC2 a malformed manifest fails with its key', () => {
    expect(problemsOf(shotsFixture({ manifest: () => ({ images: [] }) }))).toContain(
      'assets/shots/manifest.json: clips: Invalid input: expected array, received undefined',
    );
    const bad = shotsFixture({
      manifest: (m) => {
        const [clip] = m.clips;
        return { ...m, clips: [{ ...clip, audio: 'opus' }] };
      },
    });
    expect(problemsOf(bad).join('\n')).toMatch(/manifest\.json: clips\.0\.audio: /);
    const broken = shotsFixture();
    writeFileSync(join(broken, 'assets', SHOTS_MANIFEST), '{');
    expect(problemsOf(broken).join('\n')).toMatch(/manifest\.json: not valid JSON/);
  });

  it('REQ-WEB-020 WP-1002 AC2 a file name that does not follow from the entry id and theme fails', () => {
    const problems = checkShotsManifest(
      new Map<string, Buffer>([
        ...Object.entries(SHOT_FILES),
        [
          SHOTS_MANIFEST,
          Buffer.from(
            JSON.stringify(
              (() => {
                const m = manifestFor(SHOT_FILES);
                const [, dark] = m.images;
                if (dark) dark.id = 'other';
                return m;
              })(),
            ),
          ),
        ],
      ]),
    ).problems;
    expect(problems).toContain(
      'assets/shots/manifest.json: images.1: file shots/outbound-dark.png should be shots/other-dark.png',
    );
  });

  it('REQ-WEB-020 WP-1002 AC2 no generated set and no manifest is not a problem', () => {
    expect(checkShotsManifest(new Map([['tour-light.png', LIGHT]]))).toEqual({ problems: [] });
  });
});

describe('WP-1002 AC6 the page uses the manifest text (REQ-WEB-007)', () => {
  it('REQ-WEB-007 WP-1002 AC6 an image block whose alt differs from the manifest fails', () => {
    const dir = shotsFixture({
      yaml: (y) => {
        const image = y.parts[2]?.blocks.find((b) => 'image' in b)?.image as { alt: string };
        image.alt = 'Something else';
      },
    });
    expect(problemsOf(dir).join('\n')).toMatch(
      /landing\.yaml: parts\.2\.blocks\.\d+\.image\.alt: use the alt text of shots\/outbound-light\.png in assets\/shots\/manifest\.json: "The Outbound list/,
    );
  });

  it('REQ-WEB-007 WP-1002 AC6 a clip block whose caption or steps differ from the manifest fails', () => {
    const dir = shotsFixture({
      yaml: (y) => {
        const clip = y.parts[2]?.blocks.find(
          (b) => 'clip' in b && (b.clip as { file: string }).file.startsWith('clips/'),
        )?.clip as { caption: string; steps: string[] };
        clip.caption = 'Another caption.';
        clip.steps = ['One step.'];
      },
    });
    const problems = problemsOf(dir).join('\n');
    expect(problems).toMatch(
      /clip\.caption: use the caption of clips\/track\.webm in assets\/shots\/manifest\.json/,
    );
    expect(problems).toMatch(
      /clip\.steps: use the steps of clips\/track\.webm in assets\/shots\/manifest\.json/,
    );
  });
});

describe('WP-1002 AC7 no third party in the files (REQ-WEB-020)', () => {
  it('REQ-WEB-020 WP-1002 AC7 a generated PNG with a text chunk fails, even with a matching hash', () => {
    const tagged = png(64, 40, [240, 240, 240], 400);
    expect(pngMetadataChunks(tagged)).toEqual(['tEXt']);
    const files = { ...SHOT_FILES, 'shots/outbound-light.png': tagged };
    const dir = shotsFixture({
      files: { 'shots/outbound-light.png': tagged },
      manifest: () => manifestFor(files),
    });
    expect(problemsOf(dir)).toContain(
      'assets/shots/outbound-light.png: PNG holds a tEXt chunk; pnpm landing:shots writes no text or metadata chunks',
    );
  });

  it('REQ-WEB-020 WP-1002 AC7 a clip with a title, a user tag or a path fails; encoder defaults pass', () => {
    const plain = readWebm(
      webm({ apps: ['Lavf61.1.100', 'Lavf61.1.100'], tags: [['ENCODER', 'Lavf61.1.100']] }),
    );
    expect(clipMetadataProblems('c.webm', plain)).toEqual([]);
    const titled = readWebm(webm({ title: 'my clip' }));
    expect(clipMetadataProblems('c.webm', titled)).toEqual([
      'c.webm: has a title ("my clip"); clips carry only the encoder defaults',
    ]);
    const tagged = readWebm(webm({ tags: [['COMMENT', 'made by hand']] }));
    expect(clipMetadataProblems('c.webm', tagged)).toEqual([
      'c.webm: has a COMMENT tag; clips carry only the encoder defaults',
    ]);
    const path = readWebm(webm({ apps: ['Lavf', '/home/someone/ffmpeg'] }));
    expect(clipMetadataProblems('c.webm', path)).toEqual([
      'c.webm: metadata "/home/someone/ffmpeg" looks like a path or an address',
    ]);
    expect(clipMetadataProblems('c.webm', { error: 'x' })).toEqual([]);
  });

  it('REQ-WEB-020 WP-1002 AC7 a generated clip with a title fails the build', () => {
    const titled = webm({ durationMs: 8000, lastBlockMs: 8000, title: 'x' });
    const files = { ...SHOT_FILES, 'clips/track.webm': titled };
    const dir = shotsFixture({
      files: { 'clips/track.webm': titled },
      manifest: () => manifestFor(files),
    });
    expect(problemsOf(dir)).toContain(
      'assets/clips/track.webm: has a title ("x"); clips carry only the encoder defaults',
    );
  });

  it('REQ-WEB-020 pngChunks lists the chunks in order and stops at a truncated chunk', () => {
    expect(pngChunks(LIGHT).map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    expect(pngChunks(LIGHT.subarray(0, 40)).map((c) => c.type)).toEqual(['IHDR']);
    expect(pngChunks(Buffer.from('not a png'))).toEqual([]);
  });
});

describe('WP-1002 AC2 AC4 AC5 the committed set', () => {
  it('REQ-WEB-020 WP-1002 AC2 the committed assets match their manifest and the page builds', () => {
    const result = buildLanding(landingDir, guide);
    expect(result.problems).toEqual([]);
  });

  it('REQ-WEB-020 WP-1002 AC2 an empty set passes: no files, with or without an empty manifest', () => {
    expect(checkShotsManifest(new Map())).toEqual({ problems: [] });
    const empty = Buffer.from(`${JSON.stringify({ images: [], clips: [] })}\n`);
    const withManifest = checkShotsManifest(new Map([[SHOTS_MANIFEST, empty]]));
    expect(withManifest.problems).toEqual([]);
    expect(withManifest.manifest).toEqual({ images: [], clips: [] });
    // Other assets, such as the diagram, are not the capture's and need no manifest.
    expect(
      checkShotsManifest(new Map([['how-it-works.svg', Buffer.from('<svg/>')]])).problems,
    ).toEqual([]);
  });

  it('REQ-WEB-020 WP-1002b AC4 the feature tour shows every shot pair and clip of the committed set', () => {
    const result = buildLanding(landingDir, guide);
    expect(result.problems).toEqual([]);
    const shots = JSON.parse(readFileSync(join(landingDir, 'assets', SHOTS_MANIFEST), 'utf8')) as {
      images: { file: string }[];
      clips: { file: string; poster: { file: string } }[];
    };
    const expected = [
      ...shots.images.map((i) => i.file),
      ...shots.clips.flatMap((c) => [c.file, c.poster.file]),
    ].map((file) => `assets/${file}`);
    const files = [...result.files.keys()].filter((f) => /^assets\/(?:shots|clips)\//.test(f));
    expect(files.sort()).toEqual(expected.sort());
    const html = result.files.get('index.html')?.toString('utf8') ?? '';
    const tour = html.slice(html.indexOf('id="feature-tour"'), html.indexOf('id="how-it-works"'));
    for (const file of expected) expect(tour, file).toContain(file);
  });
});
