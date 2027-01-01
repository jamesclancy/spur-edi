import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  checkShotsManifest,
  pngChunks,
  SHOTS_MANIFEST,
} from '../../../tools/docs-site/src/landing/shots-manifest.ts';
import { png, webm } from '../../../tools/docs-site/test/landing/bytes.ts';
import {
  ciRefusal,
  hostsIn,
  inventedDataProblems,
  isReservedHost,
  kitSources,
  listProblems,
  listTexts,
} from '../e2e/landing/checks.ts';
import {
  buildManifest,
  type CapturedClip,
  type CapturedImage,
  capturedClipProblems,
  manifestJson,
  setBudgetProblems,
  stillProblems,
} from '../e2e/landing/manifest.ts';
import { normalisePng } from '../e2e/landing/png.ts';
import {
  CLIPS,
  type ClipEntry,
  captionsFile,
  clipFile,
  KIT_ADMIN,
  posterFile,
  routeFor,
  SHOTS,
  type ShotEntry,
  shotFile,
} from '../e2e/landing/shot-list.ts';

const SMALL_VIEWPORT = { width: 1024, height: 640 };

// WP-1002: the pure parts of the landing capture (apps/web/e2e/landing): the shot and clip lists,
// the invented data check, PNG metadata stripping, the clip limits and the manifest. The capture
// itself runs on the local stack through `pnpm landing:shots`, not in the unit suite.

const KIT = fileURLToPath(new URL('../../../packages/starter-kit/', import.meta.url));
/** A captured clip as shots.ts hands it to the manifest (WP-1006: with captions and audio). */
const captured = (id: string, video: Buffer, poster: Buffer): CapturedClip => ({
  id,
  video,
  poster,
  captions: Buffer.from(`WEBVTT\n\n${id}.1\n00:00:00.000 --> 00:00:02.000\nA line.\n`),
  loudness: { loudnessLufs: -16.1, truePeakDbtp: -2.2 },
  narration: { file: `narration/${id}.yaml`, sha256: 'c'.repeat(64) },
  voice: 'kokoro/af_heart',
  tools: {
    engine: 'onnxruntime-web 1.31.1',
    model: 'kokoro-82m-v1.0-model_quantized.onnx',
    ffmpeg: 'ffmpeg version 6.1.1-3ubuntu5',
  },
});
const shot = (over: Partial<ShotEntry> = {}): ShotEntry => ({
  ...(SHOTS[0] as ShotEntry),
  ...over,
});
const clip = (over: Partial<ClipEntry> = {}): ClipEntry => ({
  ...(CLIPS[0] as ClipEntry),
  ...over,
});

describe('WP-1002 deliverables 2 and 3: the shot and clip lists', () => {
  it('REQ-WEB-020 WP-1002 AC1 the lists are valid: six to eight shots in both themes, at most four clips', () => {
    expect(listProblems(SHOTS, CLIPS)).toEqual([]);
    expect(SHOTS.length).toBeGreaterThanOrEqual(6);
    expect(SHOTS.length).toBeLessThanOrEqual(8);
    expect(CLIPS.length).toBeLessThanOrEqual(4);
    for (const s of SHOTS) {
      expect(s.viewport).toEqual({ width: 1280, height: 800 });
      expect(s.themes).toEqual(['light', 'dark']);
    }
    for (const c of CLIPS) expect(c.theme).toBe('light');
  });

  it('REQ-WEB-007 WP-1002 AC6 every shot has alt text and every clip a caption and steps', () => {
    for (const s of SHOTS) expect(s.alt.length, s.id).toBeGreaterThan(20);
    for (const c of CLIPS) {
      expect(c.caption.length, c.id).toBeGreaterThan(5);
      expect(c.steps.length, c.id).toBeGreaterThan(1);
    }
  });

  it('REQ-WEB-020 WP-1002 listProblems names each bad entry', () => {
    expect(listProblems([shot(), shot()], [])).toEqual(['shot trace: the id is used twice']);
    expect(listProblems([shot({ id: 'Bad_Id' })], [])).toEqual([
      'shot Bad_Id: the id is not lower case letters, digits, hyphens',
    ]);
    expect(listProblems([shot({ viewport: SMALL_VIEWPORT })], [])).toEqual([
      'shot trace: the viewport is not 1280 by 800',
    ]);
    expect(listProblems([shot({ themes: ['light'] })], [])).toEqual([
      'shot trace: a shot is taken in both themes, light and dark',
    ]);
    expect(listProblems([shot({ route: '/t/{tenant}/admin/api-keys' })], [])).toEqual([
      'shot trace: the route /t/{tenant}/admin/api-keys shows secret fields',
    ]);
    expect(listProblems([shot({ route: '/docs/' })], [])).toEqual([
      'shot trace: the route /docs/ is not a console route under /t/{tenant}/',
    ]);
    expect(listProblems([shot({ alt: ' ' })], [])).toEqual(['shot trace: no alt text']);
    expect(listProblems([shot({ alt: 'See WP-1002 here' })], [])).toEqual([
      'shot trace: alt text names a planning id',
    ]);
    expect(listProblems([], [clip({ caption: '', steps: [] })])).toEqual([
      'clip build-route: no caption',
      'clip build-route: no steps for the text alternative',
    ]);
    expect(listProblems([], [clip({ steps: ['Q-1161'] })])).toEqual([
      'clip build-route step 1: text names a planning id',
    ]);
    // WP-1006: clips are 1280 by 800; the 1024 by 640 fallback is gone.
    expect(listProblems([], [clip({ viewport: SMALL_VIEWPORT })])).toEqual([
      'clip build-route: the viewport is not 1280 by 800',
    ]);
  });

  it('REQ-WEB-020 Q-1162 WP-1002 AC4 more than 12 stills per theme or more than 4 clips fail', () => {
    const shots = Array.from({ length: 10 }, (_, i) => shot({ id: `s${i}` }));
    const clips = Array.from({ length: 5 }, (_, i) => clip({ id: `c${i}` }));
    expect(listProblems(shots, clips)).toEqual([
      '15 stills per theme (shots and posters) is over the budget of 12',
      '5 clips is over the budget of 4',
    ]);
  });

  it('REQ-WEB-020 WP-1002 file names and routes follow the entry', () => {
    expect(shotFile('trace', 'dark')).toBe('shots/trace-dark.png');
    expect(clipFile('build-route')).toBe('clips/build-route.webm');
    expect(posterFile('build-route')).toBe('clips/build-route-poster.png');
    expect(routeFor('/t/{tenant}/outbound', 'kit-tour-1a2b')).toBe('/t/kit-tour-1a2b/outbound');
  });
});

describe('WP-1002 AC3 invented data only (ADR-012, Q-1095)', () => {
  const kit = kitSources(KIT);

  it('REQ-WEB-021 WP-1002 AC3 the shot list and the starter kit hold only invented data', () => {
    expect(kit.content.partners?.length).toBeGreaterThan(0);
    expect(kit.samples.length).toBeGreaterThan(0);
    expect(
      inventedDataProblems({ ...kit, texts: [...listTexts(SHOTS, CLIPS), KIT_ADMIN.email] }),
    ).toEqual([]);
  });

  it('REQ-WEB-021 WP-1002 AC3 a real host, a non-kit partner, a secret and a real X12 set fail', () => {
    const problems = inventedDataProblems({
      content: {
        partners: [{ code: 'KIT-HOME' }, { code: 'RETAILCO' }],
        channels: [
          {
            code: 'C1',
            settings: { host: 'sftp://files.partner-corp.com/in', password: 'hunter2' },
          },
          { code: 'C2', settings: { url: 'https://api.example.com/x', apiKey: '' } },
        ],
        routes: [{ code: 'R1', inbound: [{ fixedFromPartner: 'BIGBOX' }] }],
        grammars: [{ code: 'x12/850/1', editype: 'x12', messageType: '850' }],
        envelopeProfiles: [{ code: 'P', settings: { functionalIds: { '850': 'PO' } } }],
      },
      samples: [{ name: 'a.x12', text: 'ISA*00~GS*PO~ST*850*0001~SE*2*0001~' }],
      texts: ['Mail ops@acme-real.org', 'An X12 850 order'],
    });
    expect(problems).toEqual([
      'partners: RETAILCO is not a starter kit partner',
      'channels[0].settings.host: host files.partner-corp.com is outside RFC 2606',
      'channels[0].settings.password: holds a secret value',
      'routes[0].inbound[0].fixedFromPartner: partner BIGBOX is not a starter kit partner',
      'grammars: x12/850/1 is an X12 transaction set, not the invented one',
      'envelopeProfiles: P names the X12 set 850',
      'sample a.x12: holds the X12 transaction set 850',
      'text "Mail ops@acme-real.org": host acme-real.org is outside RFC 2606',
      'text "An X12 850 order": names the X12 transaction set 850',
    ]);
  });

  it('REQ-WEB-021 WP-1002 AC3 RFC 2606 and localhost hosts pass, others fail', () => {
    for (const host of [
      'example.com',
      'docs.example.org',
      'a.test',
      'x.invalid',
      'localhost',
      'b.example',
    ]) {
      expect(isReservedHost(host), host).toBe(true);
    }
    for (const host of ['example.co', 'notexample.com', 'spur.local', 'github.com']) {
      expect(isReservedHost(host), host).toBe(false);
    }
    expect(hostsIn('see https://a.example.com:8080/x and b@c.test')).toEqual([
      'a.example.com',
      'c.test',
    ]);
  });
});

describe('WP-1002 AC7 PNG metadata stripping', () => {
  it('REQ-WEB-020 WP-1002 AC7 normalisePng drops text chunks and keeps every pixel', () => {
    const tagged = png(40, 20, [10, 200, 30], 600);
    expect(pngChunks(tagged).map((c) => c.type)).toContain('tEXt');
    const clean = normalisePng(tagged);
    expect(pngChunks(clean).map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const pixels = (b: Buffer) =>
      inflateSync(
        Buffer.concat(
          pngChunks(b)
            .filter((c) => c.type === 'IDAT')
            .map((c) => c.data),
        ),
      );
    expect(pixels(clean).equals(pixels(tagged))).toBe(true);
    expect(clean.length).toBeLessThan(tagged.length);
    expect(normalisePng(clean).equals(clean)).toBe(true);
  });

  it('REQ-WEB-020 WP-1002 AC7 normalisePng joins split image data and refuses a broken file', () => {
    const whole = png(8, 8);
    const chunks = pngChunks(whole);
    const ihdr = chunks[0]?.data ?? Buffer.alloc(0);
    const raw = inflateSync(chunks[1]?.data ?? Buffer.alloc(0));
    const data = deflateSync(raw);
    const split = Buffer.concat([
      whole.subarray(0, 8 + 12 + ihdr.length),
      // Two IDAT chunks: rebuild them through normalisePng's own writer by halving the stream.
      ...[data.subarray(0, 5), data.subarray(5)].map((part) => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(part.length);
        head.write('IDAT', 4, 'latin1');
        return Buffer.concat([head, part, Buffer.alloc(4)]);
      }),
      whole.subarray(whole.length - 12),
    ]);
    expect(pngChunks(normalisePng(split)).filter((c) => c.type === 'IDAT')).toHaveLength(1);
    expect(() => normalisePng(Buffer.from('nope'))).toThrow('not a complete PNG file');
    expect(() =>
      normalisePng(Buffer.concat([whole.subarray(0, 33), whole.subarray(whole.length - 12)])),
    ).toThrow('the PNG has no image data');
  });
});

describe('WP-1002 deliverable 3 and AC4: clip and still limits (Q-1162, CR-178)', () => {
  it('WP-1006 AC2 a VP9 and Opus clip under 90 s and 6 MB passes with its duration', () => {
    expect(capturedClipProblems('c.webm', webm({ durationMs: 60_000, lastBlockMs: 9000 }))).toEqual(
      {
        problems: [],
        durationMs: 60_000,
      },
    );
  });

  it('WP-1006 AC2 a clip of 90 s or 6 MB, without Opus, another codec or a title fails', () => {
    const long = capturedClipProblems('c.webm', webm({ durationMs: 90_000 }));
    expect(long.problems).toEqual(['c.webm: 90.0 s is over the clip budget (under 90 s)']);
    const big = capturedClipProblems('c.webm', webm({ durationMs: 5000, padTo: 6_000_000 }));
    expect(big.problems).toEqual(['c.webm: 6000.0 KB is over the clip budget (under 6000.0 KB)']);
    expect(capturedClipProblems('c.webm', webm({ audio: [] })).problems).toEqual([
      'c.webm: has 0 audio tracks; a clip has exactly one (Opus)',
    ]);
    expect(capturedClipProblems('c.webm', webm({ codec: 'V_AV1' })).problems).toEqual([
      'c.webm: video codec V_AV1 is not VP9',
    ]);
    expect(capturedClipProblems('c.webm', webm({ title: '/home/x' })).problems).toEqual([
      'c.webm: has a title ("/home/x"); clips carry only the encoder defaults',
    ]);
    expect(capturedClipProblems('c.webm', Buffer.from('x')).problems).toEqual([
      'c.webm: not a WebM file: not an EBML file',
    ]);
  });

  it('Q-1162 WP-1002 AC4 a still over 300 KB, of the wrong size or with metadata fails', () => {
    const viewport = { width: 40, height: 20 };
    expect(stillProblems('s.png', png(40, 20), viewport)).toEqual([]);
    expect(stillProblems('s.png', png(40, 21), viewport)).toEqual([
      's.png: 40 by 21, expected 40 by 20',
    ]);
    expect(stillProblems('s.png', png(40, 20, [1, 1, 1], 300_000), viewport)).toEqual([
      's.png: 300.0 KB is over the still budget (under 300.0 KB)',
      's.png: holds a tEXt chunk',
    ]);
    expect(stillProblems('s.png', Buffer.from('x'), viewport)).toEqual(['s.png: not a PNG file']);
  });

  it('Q-1162 WP-1002 AC4 the whole set is held to the per-theme and clip totals', () => {
    const images: CapturedImage[] = Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      theme: 'light' as const,
      bytes: Buffer.alloc(180_000),
    }));
    const clips: CapturedClip[] = [captured('c', Buffer.alloc(100), Buffer.alloc(10))];
    expect(setBudgetProblems(images, clips, new Map([['c', 5000]]))).toEqual([
      'light theme: still count 13 is over the budget (under 13)',
      'light theme: stills total 2160.0 KB is over the budget (under 2000.0 KB)',
    ]);
    expect(setBudgetProblems([], clips, new Map())).toEqual([
      'clips/c.webm: clip duration NaN s is over the budget (under 90.0 s)',
    ]);
  });
});

describe('WP-1002 deliverable 4: the manifest', () => {
  const images: CapturedImage[] = [
    { id: 'outbound', theme: 'dark', bytes: png(8, 8, [1, 1, 1]) },
    { id: 'trace', theme: 'light', bytes: png(8, 8, [2, 2, 2]) },
    { id: 'outbound', theme: 'light', bytes: png(8, 8, [3, 3, 3]) },
    { id: 'trace', theme: 'dark', bytes: png(8, 8, [4, 4, 4]) },
  ];
  const clipsCaptured: CapturedClip[] = [
    captured('track-document', webm({ durationMs: 7000 }), png(8, 8)),
    captured('build-route', webm({ durationMs: 9000 }), png(8, 8, [9, 9, 9])),
  ];
  const input = {
    shots: SHOTS,
    clips: CLIPS,
    images,
    captured: clipsCaptured,
    durations: new Map([
      ['track-document', 7000],
      ['build-route', 9000],
    ]),
    kitVersion: '1',
    commit: 'b'.repeat(40),
    capturedAt: '2027-01-01T08:27:00.000Z',
  };

  it('REQ-WEB-020 WP-1002 AC1 the manifest lists every file in a stable order with its metadata', () => {
    const manifest = buildManifest(input);
    expect(manifest.images.map((i) => i.file)).toEqual([
      'shots/outbound-light.png',
      'shots/outbound-dark.png',
      'shots/trace-light.png',
      'shots/trace-dark.png',
    ]);
    expect(manifest.clips.map((c) => c.file)).toEqual([
      'clips/build-route.webm',
      'clips/track-document.webm',
    ]);
    const [first] = manifest.images;
    expect(first).toMatchObject({
      id: 'outbound',
      route: '/t/{tenant}/outbound',
      theme: 'light',
      viewport: { width: 1280, height: 800 },
      role: 'admin',
      kitVersion: '1',
      commit: 'b'.repeat(40),
      capturedAt: '2027-01-01T08:27:00.000Z',
      alt: SHOTS.find((s) => s.id === 'outbound')?.alt,
    });
    expect(first?.sha256).toMatch(/^[0-9a-f]{64}$/);
    const [route] = manifest.clips;
    expect(route).toMatchObject({
      durationMs: 9000,
      codec: 'V_VP9',
      audio: {
        codec: 'A_OPUS',
        channels: 1,
        sampleRate: 48_000,
        loudnessLufs: -16.1,
        truePeakDbtp: -2.2,
      },
      poster: { file: 'clips/build-route-poster.png' },
      captions: { file: 'clips/build-route.vtt' },
      narration: { file: 'narration/build-route.yaml' },
      voice: 'kokoro/af_heart',
      tools: { engine: 'onnxruntime-web 1.31.1', ffmpeg: 'ffmpeg version 6.1.1-3ubuntu5' },
      caption: CLIPS[0]?.caption,
      steps: CLIPS[0]?.steps,
    });
    const shuffled = buildManifest({
      ...input,
      images: [...images].reverse(),
      captured: [...clipsCaptured].reverse(),
    });
    expect(manifestJson(shuffled)).toBe(manifestJson(manifest));
  });

  it('REQ-WEB-020 WP-1002 AC2 a written set passes the landing build manifest check', () => {
    const manifest = buildManifest(input);
    const files = new Map<string, Buffer>([[SHOTS_MANIFEST, Buffer.from(manifestJson(manifest))]]);
    for (const image of images) files.set(shotFile(image.id, image.theme), image.bytes);
    for (const c of clipsCaptured) {
      files.set(clipFile(c.id), c.video);
      files.set(posterFile(c.id), c.poster);
      files.set(captionsFile(c.id), c.captions);
    }
    expect(checkShotsManifest(files).problems).toEqual([]);
  });

  it('REQ-WEB-020 WP-1002 an image or clip not in the lists, or a clip without duration, is refused', () => {
    expect(() =>
      buildManifest({ ...input, images: [{ id: 'nope', theme: 'light', bytes: png(1, 1) }] }),
    ).toThrow('no shot nope in the shot list');
    expect(() =>
      buildManifest({ ...input, captured: [captured('nope', webm(), png(1, 1))] }),
    ).toThrow('no clip nope in the clip list');
    expect(() => buildManifest({ ...input, durations: new Map() })).toThrow(
      'clip build-route has no duration',
    );
  });
});

describe('WP-1002 Q-1218 the capture runs locally only', () => {
  it('REQ-WEB-020 WP-1002 Q-1218 the capture refuses to start when CI or GITHUB_ACTIONS is set', () => {
    expect(ciRefusal({})).toBeUndefined();
    expect(ciRefusal({ CI: '' })).toBeUndefined();
    expect(ciRefusal({ CI: 'true' })).toMatch(/runs locally only \(CI is set\)/);
    expect(ciRefusal({ GITHUB_ACTIONS: 'true' })).toMatch(/GITHUB_ACTIONS is set/);
  });
});
