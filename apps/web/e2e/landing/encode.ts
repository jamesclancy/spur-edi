// WP-1006 deliverable 5 (CR-178 sections 2 and 9, Q-1257, Q-1273): encoding with FFmpeg, the
// developer's own Ubuntu binary on PATH. It is never added to the repository, a package or the
// lockfile, and there is no check on how it was built; its version goes in the manifest. The
// picture is VP9 in two passes with the captions burned in by libass (overlay.ts), in a WebM with
// no audio track and no metadata beyond the encoder's defaults. The argument lists and parsers here
// are unit tested (test/landing-clips.test.ts); shots.ts runs them.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export const FFMPEG_INSTALL = 'sudo apt install ffmpeg';

export const ENCODING = {
  /** Screen content at 1280 by 800 stays readable at 250 to 450 kbit/s in VP9 (CR-178 section 1). */
  videoBitrate: '420k',
} as const;

/** The path of an executable named `name` on PATH, or undefined. */
export function findOnPath(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/**
 * SPEC-Q-1257 (decided): the reason the capture cannot start without FFmpeg, or undefined when
 * an `ffmpeg` binary is on PATH.
 */
export function ffmpegMissing(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (findOnPath('ffmpeg', env) !== undefined) return undefined;
  return `no ffmpeg on PATH; the clips are encoded, with their captions burned in, by the system FFmpeg: install it with ${FFMPEG_INSTALL} and rerun`;
}

/** `ffmpeg -version`'s first line without the copyright, such as "ffmpeg version 6.1.1-3ubuntu5". */
export function ffmpegVersion(output: string): string {
  const first = output.split('\n')[0] ?? '';
  const m = /^(ffmpeg version \S+)/.exec(first.trim());
  if (m === null) throw new Error(`ffmpeg -version printed no version: "${first}"`);
  return m[1] ?? '';
}

/**
 * The VP9 passes over the recorded picture, at the frame size of the capture, cut to the
 * recording's measured length so the clip ends on the closing hold, with the captions of the ASS
 * file burned in and no audio.
 */
export function videoPassArgs(
  input: string,
  output: string,
  pass: 1 | 2,
  log: string,
  durationMs: number,
  captions: string,
): string[] {
  // The path goes into a filter graph unquoted, where these characters have meanings.
  if (/[:,;'[\]\\\s]/.test(captions))
    throw new Error(`unsafe captions path for FFmpeg: ${captions}`);
  return [
    '-hide_banner',
    '-y',
    '-i',
    input,
    '-t',
    (durationMs / 1000).toFixed(3),
    '-vf',
    `ass=${captions}`,
    '-an',
    '-c:v',
    'libvpx-vp9',
    '-b:v',
    ENCODING.videoBitrate,
    '-deadline',
    'good',
    '-cpu-used',
    '2',
    '-row-mt',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-pass',
    String(pass),
    '-passlogfile',
    log,
    '-map_metadata',
    '-1',
    ...(pass === 1 ? ['-f', 'null', '/dev/null'] : [output]),
  ];
}
