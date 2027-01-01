import { createHash } from 'node:crypto';
import { z } from 'zod';
import { NARRATION_VOICES } from './narration.ts';
import { clipMetadataProblems, readWebm } from './webm.ts';

/**
 * The manifest of the landing page's generated images and clips (WP-1002, REQ-WEB-020, Q-1161).
 * `pnpm landing:shots` writes every file under `assets/shots/` and `assets/clips/` and lists each
 * one here with its size and SHA-256; the landing build refuses any file there that the manifest
 * does not list or whose bytes differ, and any entry without its file. Screenshots are not
 * byte-stable across machines, so the build compares against the manifest, never against a rerun.
 * The capture script (apps/web/e2e/landing) writes the manifest with this schema.
 */

export { clipMetadataProblems };

export const SHOTS_DIR = 'shots';
export const CLIPS_DIR = 'clips';
/** The manifest, relative to the landing assets folder. */
export const SHOTS_MANIFEST = `${SHOTS_DIR}/manifest.json`;
const MANIFEST_LABEL = `assets/${SHOTS_MANIFEST}`;

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, {
  message: 'lower case letters, digits and hyphens',
});
const hex64 = z.string().regex(/^[0-9a-f]{64}$/, { message: 'a SHA-256 in lower-case hex' });
const text = z.string().trim().min(1);
const size = z.int().nonnegative();

export const SHOT_ROLES = ['admin', 'operator', 'viewer'] as const;
export const SHOT_THEMES = ['light', 'dark'] as const;

const common = {
  id,
  /** The console route the screen is reached from, with `{tenant}` for the tenant's slug. */
  route: z.string().regex(/^\/t\/\{tenant\}\//, { message: 'a console route under /t/{tenant}/' }),
  theme: z.enum(SHOT_THEMES),
  viewport: z.strictObject({ width: z.int().positive(), height: z.int().positive() }),
  role: z.enum(SHOT_ROLES),
  kitVersion: text,
  /** Provenance: the commit the script ran from and when it took the set, in UTC. */
  commit: z.string().regex(/^[0-9a-f]{40}$/, { message: 'a full git commit id' }),
  capturedAt: z.iso.datetime({ message: 'a UTC time such as 2027-01-01T08:27:00Z' }),
  bytes: size,
  sha256: hex64,
};

const imageEntry = z.strictObject({
  ...common,
  file: z.string().regex(/^shots\/[a-z0-9-]+\.png$/),
  /** What the screen shows; the landing source must use it as the image's alt text. */
  alt: text,
});

const clipEntry = z.strictObject({
  ...common,
  file: z.string().regex(/^clips\/[a-z0-9-]+\.webm$/),
  durationMs: z.number().nonnegative(),
  /** The video codec as the file names it (V_VP9). */
  codec: text,
  /** WP-1006 deliverable 6: the voice track as encoded and measured (CR-178 sections 2 and 8). */
  audio: z.strictObject({
    codec: text,
    channels: z.int().min(1).max(2),
    sampleRate: z.int().positive(),
    /** Integrated loudness in LUFS and true peak in dBTP, measured on the encoded clip. */
    loudnessLufs: z.number(),
    truePeakDbtp: z.number(),
  }),
  poster: z.strictObject({
    file: z.string().regex(/^clips\/[a-z0-9-]+-poster\.png$/),
    bytes: size,
    sha256: hex64,
  }),
  /** The WebVTT caption track, written from the narration and the measured audio. */
  captions: z.strictObject({
    file: z.string().regex(/^clips\/[a-z0-9-]+\.vtt$/),
    bytes: size,
    sha256: hex64,
  }),
  /** The narration file the clip was voiced from, relative to docs/landing, and its SHA-256. */
  narration: z.strictObject({
    file: z.string().regex(/^narration\/[a-z0-9-]+\.yaml$/),
    sha256: hex64,
  }),
  voice: z.enum(NARRATION_VOICES),
  /** The versions that made the clip: the TTS runtime, the model file and FFmpeg. */
  tools: z.strictObject({ engine: text, model: text, ffmpeg: text }),
  caption: text,
  /** The text alternative: the steps the clip shows, in order. */
  steps: z.array(text).min(1),
});

export const shotsManifestSchema = z.strictObject({
  images: z.array(imageEntry),
  clips: z.array(clipEntry),
});

export type ShotsManifest = z.infer<typeof shotsManifestSchema>;
export type ShotImageEntry = z.infer<typeof imageEntry>;
export type ShotClipEntry = z.infer<typeof clipEntry>;

/** Whether an asset name falls under the manifest: a file in shots/ or clips/. */
export const isGenerated = (name: string) =>
  name !== SHOTS_MANIFEST && (name.startsWith(`${SHOTS_DIR}/`) || name.startsWith(`${CLIPS_DIR}/`));

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's chunks in order (RFC 2083), up to the first truncated one; none for a non-PNG. */
export function pngChunks(buf: Buffer): { type: string; data: Buffer }[] {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return [];
  const chunks: { type: string; data: Buffer }[] = [];
  let at = 8;
  while (at + 12 <= buf.length) {
    const length = buf.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > buf.length) break;
    chunks.push({
      type: buf.toString('latin1', at + 4, at + 8),
      data: buf.subarray(at + 8, end - 4),
    });
    at = end;
  }
  return chunks;
}

/** Chunks that carry text or metadata: the capture script writes none of them. */
export const PNG_METADATA_CHUNKS = ['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'iCCP'];

/** The metadata chunk types a PNG holds, in file order. */
export const pngMetadataChunks = (buf: Buffer): string[] =>
  pngChunks(buf)
    .map((c) => c.type)
    .filter((type) => PNG_METADATA_CHUNKS.includes(type));

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function parseManifest(bytes: Buffer): { manifest?: ShotsManifest; problems: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    return { problems: [`${MANIFEST_LABEL}: not valid JSON: ${(error as Error).message}`] };
  }
  const parsed = shotsManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map(
        (issue) =>
          `${MANIFEST_LABEL}: ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
      ),
    };
  }
  return { manifest: parsed.data, problems: [] };
}

/**
 * File names that follow from each entry: `<id>-<theme>.png`, `<id>.webm`, `<id>-poster.png`,
 * `<id>.vtt` and the narration `narration/<id>.yaml`.
 */
function namingProblems(manifest: ShotsManifest): string[] {
  const problems: string[] = [];
  const expect = (key: string, actual: string, wanted: string) => {
    if (actual !== wanted) {
      problems.push(`${MANIFEST_LABEL}: ${key}: file ${actual} should be ${wanted}`);
    }
  };
  manifest.images.forEach((image, i) => {
    expect(`images.${i}`, image.file, `${SHOTS_DIR}/${image.id}-${image.theme}.png`);
  });
  manifest.clips.forEach((clip, i) => {
    expect(`clips.${i}`, clip.file, `${CLIPS_DIR}/${clip.id}.webm`);
    expect(`clips.${i}.poster`, clip.poster.file, `${CLIPS_DIR}/${clip.id}-poster.png`);
    expect(`clips.${i}.captions`, clip.captions.file, `${CLIPS_DIR}/${clip.id}.vtt`);
    expect(`clips.${i}.narration`, clip.narration.file, `narration/${clip.id}.yaml`);
  });
  return problems;
}

/**
 * Checks the generated assets against the manifest. `assets` holds every file under the landing
 * assets folder by its relative name, the manifest included. Without generated files and without
 * a manifest there is nothing to check.
 */
export function checkShotsManifest(assets: ReadonlyMap<string, Buffer>): {
  manifest?: ShotsManifest;
  problems: string[];
} {
  const generated = [...assets.keys()].filter(isGenerated).sort();
  const manifestBytes = assets.get(SHOTS_MANIFEST);
  const notListed = (name: string) =>
    `assets/${name}: not in ${MANIFEST_LABEL}; images and clips come from pnpm landing:shots`;
  if (manifestBytes === undefined) return { problems: generated.map(notListed) };
  const { manifest, problems } = parseManifest(manifestBytes);
  if (manifest === undefined) return { problems };

  problems.push(...namingProblems(manifest));
  const listed = new Map<string, { bytes: number; sha256: string }>();
  const list = (file: string, entry: { bytes: number; sha256: string }) => {
    if (listed.has(file)) problems.push(`${MANIFEST_LABEL}: ${file} is listed more than once`);
    listed.set(file, entry);
  };
  for (const image of manifest.images) list(image.file, image);
  for (const clip of manifest.clips) {
    list(clip.file, clip);
    list(clip.poster.file, clip.poster);
    list(clip.captions.file, clip.captions);
  }

  for (const name of generated) {
    const bytes = assets.get(name) ?? Buffer.alloc(0);
    const entry = listed.get(name);
    if (entry === undefined) {
      problems.push(notListed(name));
      continue;
    }
    if (sha256(bytes) !== entry.sha256) {
      problems.push(
        `assets/${name}: its bytes differ from the SHA-256 in ${MANIFEST_LABEL} (edited by hand?); rerun pnpm landing:shots`,
      );
    } else if (bytes.length !== entry.bytes) {
      problems.push(
        `assets/${name}: ${bytes.length} bytes, but ${MANIFEST_LABEL} says ${entry.bytes}`,
      );
    }
    if (name.endsWith('.png')) {
      for (const type of pngMetadataChunks(bytes)) {
        problems.push(
          `assets/${name}: PNG holds a ${type} chunk; pnpm landing:shots writes no text or metadata chunks`,
        );
      }
    }
    if (name.endsWith('.webm'))
      problems.push(...clipMetadataProblems(`assets/${name}`, readWebm(bytes)));
  }
  for (const file of [...listed.keys()].sort()) {
    if (!assets.has(file)) problems.push(`${MANIFEST_LABEL}: ${file} is listed but has no file`);
  }
  return { manifest, problems };
}
