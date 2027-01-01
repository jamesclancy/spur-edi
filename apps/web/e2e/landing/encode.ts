// WP-1006 deliverable 5 (CR-178 sections 2 and 9, Q-1257): encoding and mixing with FFmpeg, the
// developer's own Ubuntu binary on PATH. It is never added to the repository, a package or the
// lockfile, and there is no check on how it was built; its version goes in the manifest. The
// picture is VP9 in two passes, the voice track is normalised to -16 LUFS integrated with a true
// peak under -1.5 dBTP and encoded to Opus mono at 48 kHz, and both are muxed into WebM with no
// metadata beyond the encoder's defaults. The argument lists and parsers here are unit tested
// (test/landing-clips.test.ts); shots.ts runs them.
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export const FFMPEG_INSTALL = 'sudo apt install ffmpeg';

export const ENCODING = {
  /** Screen content at 1280 by 800 stays readable at 250 to 450 kbit/s in VP9 (CR-178 section 1). */
  videoBitrate: '420k',
  audioBitrate: '40k',
  sampleRate: 48_000,
  loudnessLufs: -16,
  /** The loudnorm target sits under the -1.5 dBTP limit, leaving room for the Opus encoder. */
  truePeakTarget: -2,
  truePeakLimit: -1.5,
  loudnessRange: 11,
  /** The measured loudness of the encoded clip is within 1 LU of the target (AC1). */
  loudnessTolerance: 1,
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
  return `no ffmpeg on PATH; the clips are encoded and mixed with the system FFmpeg: install it with ${FFMPEG_INSTALL} and rerun`;
}

/** `ffmpeg -version`'s first line without the copyright, such as "ffmpeg version 6.1.1-3ubuntu5". */
export function ffmpegVersion(output: string): string {
  const first = output.split('\n')[0] ?? '';
  const m = /^(ffmpeg version \S+)/.exec(first.trim());
  if (m === null) throw new Error(`ffmpeg -version printed no version: "${first}"`);
  return m[1] ?? '';
}

/**
 * The VP9 passes over the recorded picture (no audio), at the frame size of the capture, cut to
 * the recording's measured length so the clip ends on the closing hold.
 */
export function videoPassArgs(
  input: string,
  output: string,
  pass: 1 | 2,
  log: string,
  durationMs: number,
): string[] {
  return [
    '-hide_banner',
    '-y',
    '-i',
    input,
    '-t',
    (durationMs / 1000).toFixed(3),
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

const loudnorm = `loudnorm=I=${ENCODING.loudnessLufs}:TP=${ENCODING.truePeakTarget}:LRA=${ENCODING.loudnessRange}`;

/** The first loudnorm pass: measures the voice track and prints its figures as JSON. */
export function loudnessMeasureArgs(wav: string): string[] {
  return ['-hide_banner', '-i', wav, '-af', `${loudnorm}:print_format=json`, '-f', 'null', '-'];
}

export interface LoudnormMeasure {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/** The JSON block loudnorm prints at the end of its output. */
export function parseLoudnorm(stderr: string): LoudnormMeasure {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('loudnorm printed no measurement');
  const json = JSON.parse(stderr.slice(start, end + 1)) as Partial<LoudnormMeasure>;
  for (const key of [
    'input_i',
    'input_tp',
    'input_lra',
    'input_thresh',
    'target_offset',
  ] as const) {
    if (typeof json[key] !== 'string') throw new Error(`loudnorm printed no ${key}`);
  }
  return json as LoudnormMeasure;
}

/** The second pass: normalise with the measured figures, then Opus mono at 48 kHz. */
export function voiceEncodeArgs(wav: string, measured: LoudnormMeasure, output: string): string[] {
  const filter = [
    `${loudnorm}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}`,
    `measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}`,
    `offset=${measured.target_offset}:linear=true`,
  ].join(':');
  return [
    '-hide_banner',
    '-y',
    '-i',
    wav,
    '-af',
    `${filter},aresample=${ENCODING.sampleRate}`,
    '-c:a',
    'libopus',
    '-b:a',
    ENCODING.audioBitrate,
    '-ac',
    '1',
    '-ar',
    String(ENCODING.sampleRate),
    '-map_metadata',
    '-1',
    output,
  ];
}

/** Muxes the picture and the voice into one WebM, copying both and dropping input metadata. */
export function muxArgs(video: string, voice: string, output: string): string[] {
  return [
    '-hide_banner',
    '-y',
    '-i',
    video,
    '-i',
    voice,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c',
    'copy',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    output,
  ];
}

/** Measures the encoded clip's loudness and true peak (EBU R 128). */
export function loudnessCheckArgs(clip: string): string[] {
  return [
    '-hide_banner',
    '-i',
    clip,
    '-map',
    '0:a:0',
    '-af',
    'ebur128=peak=true',
    '-f',
    'null',
    '-',
  ];
}

/** The integrated loudness and true peak from ebur128's summary. */
export function parseEbur128(stderr: string): { loudnessLufs: number; truePeakDbtp: number } {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const loudness = /I:\s+(-?[\d.]+|-inf) LUFS/.exec(summary)?.[1];
  const peak = /True peak:\s+Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(summary)?.[1];
  if (loudness === undefined || peak === undefined) throw new Error('ebur128 printed no summary');
  const number = (v: string) => (v === '-inf' ? Number.NEGATIVE_INFINITY : Number(v));
  return { loudnessLufs: number(loudness), truePeakDbtp: number(peak) };
}

/** AC1: the clip's loudness within 1 LU of -16 LUFS and its true peak under -1.5 dBTP. */
export function loudnessProblems(
  file: string,
  measured: { loudnessLufs: number; truePeakDbtp: number },
): string[] {
  const problems: string[] = [];
  if (!(Math.abs(measured.loudnessLufs - ENCODING.loudnessLufs) <= ENCODING.loudnessTolerance)) {
    problems.push(`${file}: loudness ${measured.loudnessLufs} LUFS is not within 1 LU of -16 LUFS`);
  }
  if (!(measured.truePeakDbtp < ENCODING.truePeakLimit)) {
    problems.push(`${file}: true peak ${measured.truePeakDbtp} dBTP is not under -1.5 dBTP`);
  }
  return problems;
}
