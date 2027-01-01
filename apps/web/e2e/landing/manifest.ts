// WP-1002 deliverables 3 and 4: the capture's limit checks and its manifest. shots.ts runs these
// on what the capture wrote, before anything replaces the committed set; each problem names the
// file, so an over-budget image or clip fails the script and nothing is written.
import { createHash } from 'node:crypto';
import { checkBudget, LANDING_BUDGET } from '../../../../tools/docs-site/src/landing/budget.ts';
import { pngSize } from '../../../../tools/docs-site/src/landing/images.ts';
import {
  pngMetadataChunks,
  type ShotsManifest,
  shotsManifestSchema,
} from '../../../../tools/docs-site/src/landing/shots-manifest.ts';
import {
  clipMetadataProblems,
  clipProblems,
  readWebm,
} from '../../../../tools/docs-site/src/landing/webm.ts';
import {
  type ClipEntry,
  captionsFile,
  clipFile,
  posterFile,
  type ShotEntry,
  shotFile,
  type Theme,
  type Viewport,
} from './shot-list.ts';

/** A clip's track of a type (1 video, 2 audio) as the file names it, for the manifest. */
export function clipTrack(bytes: Buffer, type: 1 | 2) {
  const info = readWebm(bytes);
  if ('error' in info) return undefined;
  return info.tracks.find((t) => t.type === type);
}

export interface CapturedImage {
  id: string;
  theme: Theme;
  bytes: Buffer;
}

export interface CapturedClip {
  id: string;
  video: Buffer;
  poster: Buffer;
  /** WP-1006: the WebVTT captions written from the narration and the measured audio. */
  captions: Buffer;
  /** The encoded clip's measured loudness and true peak. */
  loudness: { loudnessLufs: number; truePeakDbtp: number };
  narration: { file: string; sha256: string };
  voice: 'kokoro/af_heart' | 'piper/en_US-ljspeech';
  tools: { engine: string; model: string; ffmpeg: string };
}

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} KB`;

/** A still's problems: not a PNG of the expected size, over 300 KB or with metadata. */
export function stillProblems(file: string, bytes: Buffer, viewport: Viewport): string[] {
  const problems: string[] = [];
  const size = pngSize(bytes);
  if (size === undefined) return [`${file}: not a PNG file`];
  if (size.width !== viewport.width || size.height !== viewport.height) {
    problems.push(
      `${file}: ${size.width} by ${size.height}, expected ${viewport.width} by ${viewport.height}`,
    );
  }
  if (bytes.length >= LANDING_BUDGET.stillBytes) {
    problems.push(
      `${file}: ${kb(bytes.length)} is over the still budget (under ${kb(LANDING_BUDGET.stillBytes)})`,
    );
  }
  for (const type of pngMetadataChunks(bytes)) problems.push(`${file}: holds a ${type} chunk`);
  return problems;
}

/**
 * A clip's problems: not one VP9 and one Opus track, 90 seconds or longer, 6 MB or larger, or
 * carrying metadata beyond the encoder's defaults (CR-178). Returns the duration when known.
 */
export function capturedClipProblems(
  file: string,
  bytes: Buffer,
): { problems: string[]; durationMs?: number } {
  const info = readWebm(bytes);
  const problems = [...clipProblems(file, info), ...clipMetadataProblems(file, info)];
  if ('error' in info) return { problems };
  const durationMs = info.durationMs;
  if (durationMs !== undefined && durationMs >= LANDING_BUDGET.clipMs) {
    problems.push(
      `${file}: ${(durationMs / 1000).toFixed(1)} s is over the clip budget (under ${LANDING_BUDGET.clipMs / 1000} s)`,
    );
  }
  if (bytes.length >= LANDING_BUDGET.clipBytes) {
    problems.push(
      `${file}: ${kb(bytes.length)} is over the clip budget (under ${kb(LANDING_BUDGET.clipBytes)})`,
    );
  }
  return durationMs === undefined ? { problems } : { problems, durationMs };
}

/** The budget over the whole set, as the landing build measures it. */
export function setBudgetProblems(
  images: readonly CapturedImage[],
  clips: readonly CapturedClip[],
  durations: ReadonlyMap<string, number>,
): string[] {
  return checkBudget({
    html: { file: 'index.html', bytes: 0 },
    css: { file: 'styles.css', bytes: 0 },
    stills: [
      ...images.map((i) => ({
        file: shotFile(i.id, i.theme),
        bytes: i.bytes.length,
        themes: [i.theme],
      })),
      ...clips.map((c) => ({
        file: posterFile(c.id),
        bytes: c.poster.length,
        themes: ['light', 'dark'] as Theme[],
      })),
    ],
    clips: clips.map((c) => ({
      file: clipFile(c.id),
      bytes: c.video.length,
      durationMs: durations.get(c.id) ?? Number.NaN,
    })),
  }).problems;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const THEME_ORDER: Record<Theme, number> = { light: 0, dark: 1 };

export interface ManifestInput {
  shots: readonly ShotEntry[];
  clips: readonly ClipEntry[];
  images: readonly CapturedImage[];
  captured: readonly CapturedClip[];
  durations: ReadonlyMap<string, number>;
  kitVersion: string;
  commit: string;
  /** When the capture took the set (ISO 8601, UTC). */
  capturedAt: string;
}

/**
 * The manifest of a captured set, in a deterministic order: images by id, light before dark, then
 * clips by id. Each entry takes its route, role, viewport and text from the lists.
 */
export function buildManifest(input: ManifestInput): ShotsManifest {
  const shotOf = (id: string) => {
    const shot = input.shots.find((s) => s.id === id);
    if (shot === undefined) throw new Error(`no shot ${id} in the shot list`);
    return shot;
  };
  const clipOf = (id: string) => {
    const clip = input.clips.find((c) => c.id === id);
    if (clip === undefined) throw new Error(`no clip ${id} in the clip list`);
    return clip;
  };
  const meta = { kitVersion: input.kitVersion, commit: input.commit, capturedAt: input.capturedAt };
  const images = [...input.images]
    .sort((a, b) => a.id.localeCompare(b.id) || THEME_ORDER[a.theme] - THEME_ORDER[b.theme])
    .map((image) => {
      const shot = shotOf(image.id);
      return {
        id: image.id,
        file: shotFile(image.id, image.theme),
        route: shot.route,
        theme: image.theme,
        viewport: { ...shot.viewport },
        role: shot.role,
        ...meta,
        bytes: image.bytes.length,
        sha256: sha256(image.bytes),
        alt: shot.alt,
      };
    });
  const clips = [...input.captured]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((captured) => {
      const clip = clipOf(captured.id);
      const durationMs = input.durations.get(captured.id);
      if (durationMs === undefined) throw new Error(`clip ${captured.id} has no duration`);
      const audio = clipTrack(captured.video, 2);
      return {
        id: clip.id,
        file: clipFile(clip.id),
        route: clip.route,
        theme: clip.theme,
        viewport: { ...clip.viewport },
        role: clip.role,
        ...meta,
        bytes: captured.video.length,
        sha256: sha256(captured.video),
        durationMs,
        codec: clipTrack(captured.video, 1)?.codec ?? '',
        audio: {
          codec: audio?.codec ?? '',
          channels: audio?.channels ?? 0,
          sampleRate: audio?.sampleRate ?? 0,
          ...captured.loudness,
        },
        poster: {
          file: posterFile(clip.id),
          bytes: captured.poster.length,
          sha256: sha256(captured.poster),
        },
        captions: {
          file: captionsFile(clip.id),
          bytes: captured.captions.length,
          sha256: sha256(captured.captions),
        },
        narration: { ...captured.narration },
        voice: captured.voice,
        tools: { ...captured.tools },
        caption: clip.caption,
        steps: [...clip.steps],
      };
    });
  return shotsManifestSchema.parse({ images, clips });
}

export const manifestJson = (manifest: ShotsManifest) => `${JSON.stringify(manifest, null, 2)}\n`;
