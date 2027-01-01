// Usage: pnpm landing:shots [--out docs/landing/assets] [--check] [playwright args]
//        pnpm landing:clips [--out docs/landing/assets]   (the clips only; the stills stay)
// WP-1002, WP-1006: takes the landing page's screenshots and narrated clips from the real console
// against the starter kit, then writes them with their captions and manifest. Steps:
//  1. checks the shot and clip lists, that the kit and the narration hold only invented data, that
//     every scripted clip step has a narration line, the camera plans, and that the lexicon has
//     every narration word (AC3, AC4, AC5, AC7); with --check it stops there, with no stack;
//  2. refuses to go on under CI or GITHUB_ACTIONS, or without an `ffmpeg` on PATH (Q-1257);
//  3. voices every narration line with the local voice (tools/landing-voice) and measures it;
//  4. builds the starter kit bundle with its folders in a temporary directory;
//  5. runs e2e/landing/capture.spec.ts through e2e/stack-run.ts, which starts its own isolated
//     stack on random ports (or reuses one: E2E_STACK_URL, see stack-run.ts), pacing each clip to
//     its voice and moving its camera;
//  6. for each clip places the line audio at the measured offsets, normalises and encodes it to
//     Opus, encodes the picture to VP9 in two passes, muxes both, writes the WebVTT captions and
//     checks loudness, length and tracks; strips each PNG to the chunks that draw it; checks every
//     image and clip against the budget, and only then replaces `<out>/shots` and `<out>/clips`
//     (only `<out>/clips` with --clips) and writes `<out>/shots/manifest.json`. On any problem it
//     writes nothing.
// Rerun it after a change to any screen in the shot list or to a narration file
// (docs/landing/README.md). It runs locally only (Q-1218).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  buildStarterKit,
  KIT_VERSION,
  kitContent,
} from '../../../../packages/starter-kit/src/index.ts';
import { LEXICON_FILE, type Narration } from '../../../../tools/docs-site/src/landing/narration.ts';
import {
  SHOTS_MANIFEST,
  type ShotsManifest,
  shotsManifestSchema,
} from '../../../../tools/docs-site/src/landing/shots-manifest.ts';
import {
  assertVoiced,
  KOKORO_FILES,
  type LineAudio,
  parseLexicon,
  runtimeVersion,
  SAMPLE_RATE,
  synthesise,
  wav,
  writeVtt,
} from '../../../../tools/landing-voice/src/index.ts';
import { cameraPlan, type LineRecord, recordProblems } from './camera.ts';
import {
  ciRefusal,
  inventedDataProblems,
  kitSources,
  listProblems,
  listTexts,
  narrationProblems,
} from './checks.ts';
import {
  ffmpegMissing,
  ffmpegVersion,
  loudnessCheckArgs,
  loudnessMeasureArgs,
  loudnessProblems,
  muxArgs,
  parseEbur128,
  parseLoudnorm,
  videoPassArgs,
  voiceEncodeArgs,
} from './encode.ts';
import {
  buildManifest,
  type CapturedClip,
  type CapturedImage,
  capturedClipProblems,
  manifestJson,
  setBudgetProblems,
  stillProblems,
} from './manifest.ts';
import { LANDING_DIR, type LoadedNarration, loadNarration } from './narration.ts';
import { lengthProblems, voiceTrack } from './pacing.ts';
import { normalisePng } from './png.ts';
import { CLIPS, KIT_ADMIN, SCRIPTED_STEPS, SHOTS, TENANT_SLUG_PREFIX } from './shot-list.ts';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const web = join(repo, 'apps/web');

const { values, positionals } = parseArgs({
  options: {
    out: { type: 'string', default: join(repo, 'docs/landing/assets') },
    check: { type: 'boolean', default: false },
    clips: { type: 'boolean', default: false },
  },
  allowPositionals: true,
  strict: false,
});
const out = String(values.out);
const clipsOnly = values.clips === true;
const command = clipsOnly ? 'landing:clips' : 'landing:shots';

function fail(problems: string[]): never {
  process.stderr.write(`${command} failed:\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
  process.exit(1);
}

// 1. The lists, the data and the narration, before anything starts.
const kitRoot = mkdtempSync(join(tmpdir(), 'spur-landing-kit-'));
const work = mkdtempSync(join(tmpdir(), 'spur-landing-shots-'));
const cleanup = () => {
  rmSync(kitRoot, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
};
process.on('exit', cleanup);

const narrations = new Map<string, LoadedNarration>();
const preflight: string[] = [];
for (const clip of CLIPS) {
  try {
    narrations.set(clip.id, loadNarration(clip.id));
  } catch (error) {
    preflight.push((error as Error).message);
  }
}
const spoken = [...narrations.values()].flatMap((n) => n.narration.lines.map((l) => l.say));
const lexicon = parseLexicon(readFileSync(join(LANDING_DIR, LEXICON_FILE), 'utf8'), LEXICON_FILE);
try {
  // AC5: a word missing from the lexicon fails before capture, listing every missing word.
  assertVoiced(lexicon, spoken);
} catch (error) {
  preflight.push((error as Error).message);
}
preflight.push(
  ...listProblems(SHOTS, CLIPS),
  ...narrationProblems(
    CLIPS,
    new Map<string, Narration>([...narrations].map(([id, n]) => [id, n.narration])),
    SCRIPTED_STEPS,
  ),
  ...[...narrations.values()].flatMap((n) => cameraPlan(n.narration).problems),
  ...inventedDataProblems({
    // The tenant's data before capture: the bundle it imports, folders included.
    content: kitContent({ folderRoot: kitRoot }) as unknown as Record<string, unknown[]>,
    samples: kitSources(join(repo, 'packages/starter-kit')).samples,
    texts: [...listTexts(SHOTS, CLIPS), ...spoken, KIT_ADMIN.email],
  }),
);
if (preflight.length > 0) fail(preflight);
if (values.check === true) {
  process.stdout.write(
    `${command}: ${SHOTS.length} shots, ${CLIPS.length} clips and their narration checked; the kit data is invented\n`,
  );
  process.exit(0);
}

// 2. Local only, and FFmpeg present. SPEC-Q-1218 (answered), SPEC-Q-1257 (decided).
const refusal = ciRefusal(process.env);
if (refusal !== undefined) fail([refusal]);
const noFfmpeg = ffmpegMissing(process.env);
if (noFfmpeg !== undefined) fail([noFfmpeg]);
const ffmpeg = ffmpegVersion(execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }));

// 3. The voice: every line spoken and measured before the capture paces the clips to it.
const voices = new Map<string, LineAudio[]>();
const plan: Record<string, Record<string, number>> = {};
for (const [id, { narration }] of narrations) {
  process.stdout.write(`${command}: voicing ${id} (${narration.lines.length} lines)\n`);
  const lines = await synthesise(
    narration.lines.map((line) => line.say),
    narration.voice,
    { lexicon },
  );
  voices.set(id, lines);
  plan[id] = Object.fromEntries(
    narration.lines.map((line, i) => [line.step, lines[i]?.durationMs ?? 0]),
  );
}
const stage = join(work, 'stage');
mkdirSync(stage, { recursive: true });
const voicePlan = join(work, 'voice-plan.json');
writeFileSync(voicePlan, JSON.stringify(plan));

// 4. The kit bundle, with its localdir folders under kitRoot.
const zip = join(work, 'spur-starter-kit.zip');
writeFileSync(zip, buildStarterKit({ folderRoot: kitRoot }).bytes);
const slug = `${TENANT_SLUG_PREFIX}-${randomBytes(3).toString('hex')}`;

// 5. The capture on the local stack.
const code = await new Promise<number>((resolve) => {
  const child = spawn('node', [join(web, 'e2e/stack-run.ts'), ...positionals], {
    cwd: web,
    stdio: 'inherit',
    env: {
      ...process.env,
      E2E_STACK_CONFIG: 'playwright.landing.config.ts',
      E2E_STACK_PROJECT_PREFIX: process.env.E2E_STACK_PROJECT_PREFIX ?? 'spur-shots',
      LANDING_SHOTS_STAGE: stage,
      LANDING_KIT_ROOT: kitRoot,
      LANDING_KIT_ZIP: zip,
      LANDING_TENANT_SLUG: slug,
      LANDING_VOICE_PLAN: voicePlan,
      LANDING_CLIPS_ONLY: clipsOnly ? '1' : '0',
    },
  });
  child.on('exit', (exit) => resolve(exit ?? 1));
});
if (code !== 0) fail([`the capture failed (exit ${code}); nothing was written`]);

// 6. Mix, encode, check, strip and write.
const lineRecord = z.strictObject({
  step: z.string(),
  focus: z.string(),
  scale: z.number(),
  region: z
    .strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
    .optional(),
  moves: z.int(),
  startMs: z.number(),
  durationMs: z.number(),
});
const { capturedAt, records } = z
  .strictObject({
    capturedAt: z.iso.datetime(),
    records: z.array(
      z.strictObject({
        kind: z.enum(['image', 'clip']),
        id: z.string(),
        theme: z.enum(['light', 'dark']).optional(),
        file: z.string(),
        poster: z.string().optional(),
        lines: z.array(lineRecord).optional(),
        totalMs: z.number().optional(),
      }),
    ),
  })
  .parse(JSON.parse(readFileSync(join(stage, 'capture.json'), 'utf8')));

/** Runs FFmpeg and returns what it printed on stderr; a failure names the step. */
function runFfmpeg(step: string, args: string[]): string {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    fail([`ffmpeg failed to ${step} (exit ${result.status}): ${result.stderr.slice(-2000)}`]);
  }
  return result.stderr;
}

/** The clip's voice, picture and captions, mixed and encoded; its camera record checked. */
function encodeClip(id: string, raw: string, lines: LineRecord[], totalMs: number) {
  const loaded = narrations.get(id);
  const audio = voices.get(id);
  if (loaded === undefined || audio === undefined) fail([`clip ${id}: no narration or voice`]);
  const problems = recordProblems(id, lines);
  const dir = join(work, 'encode', id);
  mkdirSync(dir, { recursive: true });
  const track = voiceTrack(
    lines.map((line, i) => ({
      step: line.step,
      startMs: line.startMs,
      pcm: audio[i]?.pcm ?? new Float32Array(),
    })),
    totalMs,
    SAMPLE_RATE,
  );
  writeFileSync(join(dir, 'voice.wav'), wav(track, SAMPLE_RATE));
  const log = join(dir, 'vp9');
  runFfmpeg('encode the picture (pass 1)', videoPassArgs(raw, '', 1, log, totalMs));
  runFfmpeg(
    'encode the picture (pass 2)',
    videoPassArgs(raw, join(dir, 'video.webm'), 2, log, totalMs),
  );
  const measured = parseLoudnorm(
    runFfmpeg('measure the voice', loudnessMeasureArgs(join(dir, 'voice.wav'))),
  );
  runFfmpeg(
    'encode the voice',
    voiceEncodeArgs(join(dir, 'voice.wav'), measured, join(dir, 'voice.ogg')),
  );
  runFfmpeg(
    'mux the clip',
    muxArgs(join(dir, 'video.webm'), join(dir, 'voice.ogg'), join(dir, 'clip.webm')),
  );
  const loudness = parseEbur128(
    runFfmpeg('measure the clip', loudnessCheckArgs(join(dir, 'clip.webm'))),
  );
  problems.push(...loudnessProblems(`clips/${id}.webm`, loudness));
  const captions = Buffer.from(
    writeVtt(
      lines.map((line, i) => ({
        step: line.step,
        text: loaded.narration.lines[i]?.say ?? '',
        startMs: line.startMs,
        durationMs: line.durationMs,
      })),
    ),
  );
  return { video: readFileSync(join(dir, 'clip.webm')), captions, loudness, problems };
}

const problems: string[] = [];
const images: CapturedImage[] = [];
const clips: CapturedClip[] = [];
const durations = new Map<string, number>();
const tools = {
  engine: runtimeVersion(),
  model: `${KOKORO_FILES.model.name} (sha256 ${KOKORO_FILES.model.sha256.slice(0, 12)})`,
  ffmpeg,
};
for (const record of records) {
  if (record.kind === 'image' && record.theme !== undefined) {
    const bytes = normalisePng(readFileSync(join(stage, record.file)));
    const shot = SHOTS.find((s) => s.id === record.id);
    if (shot) problems.push(...stillProblems(record.file, bytes, shot.viewport));
    images.push({ id: record.id, theme: record.theme, bytes });
  } else if (record.kind === 'clip' && record.poster !== undefined) {
    const loaded = narrations.get(record.id);
    const clip = CLIPS.find((c) => c.id === record.id);
    if (loaded === undefined || clip === undefined) {
      problems.push(`clip ${record.id} is not in the clip list`);
      continue;
    }
    const poster = normalisePng(readFileSync(join(stage, record.poster)));
    problems.push(...stillProblems(record.poster, poster, clip.viewport));
    const encoded = encodeClip(
      record.id,
      join(stage, record.file),
      record.lines ?? [],
      record.totalMs ?? 0,
    );
    problems.push(...encoded.problems);
    const file = `clips/${record.id}.webm`;
    const checked = capturedClipProblems(file, encoded.video);
    process.stdout.write(
      `${file}: ${(encoded.video.length / 1000).toFixed(1)} KB, ${((checked.durationMs ?? 0) / 1000).toFixed(1)} s, ${encoded.loudness.loudnessLufs} LUFS\n`,
    );
    problems.push(...checked.problems);
    if (checked.durationMs !== undefined) {
      durations.set(record.id, checked.durationMs);
      problems.push(...lengthProblems(record.id, checked.durationMs));
    }
    clips.push({
      id: record.id,
      video: encoded.video,
      poster,
      captions: encoded.captions,
      loudness: encoded.loudness,
      narration: { file: loaded.file, sha256: loaded.sha256 },
      voice: loaded.narration.voice,
      tools,
    });
  }
}
// With --clips the committed stills and their manifest entries stay as they are.
const previous: ShotsManifest | undefined =
  clipsOnly && existsSync(join(out, SHOTS_MANIFEST))
    ? shotsManifestSchema.parse(JSON.parse(readFileSync(join(out, SHOTS_MANIFEST), 'utf8')))
    : undefined;
if (clipsOnly && previous === undefined)
  problems.push(`--clips needs a manifest in ${out}; run pnpm landing:shots`);
if (!clipsOnly) {
  for (const shot of SHOTS) {
    for (const theme of shot.themes) {
      if (!images.some((i) => i.id === shot.id && i.theme === theme)) {
        problems.push(`shot ${shot.id} (${theme}) was not captured`);
      }
    }
  }
}
for (const clip of CLIPS) {
  if (!clips.some((c) => c.id === clip.id)) problems.push(`clip ${clip.id} was not captured`);
}
const kept: CapturedImage[] = (previous?.images ?? []).map((entry) => ({
  id: entry.id,
  theme: entry.theme,
  bytes: readFileSync(join(out, entry.file)),
}));
problems.push(...setBudgetProblems(clipsOnly ? kept : images, clips, durations));
if (problems.length > 0) fail(problems);

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const built = buildManifest({
  shots: SHOTS,
  clips: CLIPS,
  images: clipsOnly ? [] : images,
  captured: clips,
  durations,
  kitVersion: KIT_VERSION,
  commit,
  capturedAt,
});
const manifest = shotsManifestSchema.parse({
  images: previous?.images ?? built.images,
  clips: built.clips,
});
for (const dir of clipsOnly ? ['clips'] : ['shots', 'clips']) {
  rmSync(join(out, dir), { recursive: true, force: true });
  mkdirSync(join(out, dir), { recursive: true });
}
if (!clipsOnly) {
  for (const entry of manifest.images) {
    const image = images.find((i) => `shots/${i.id}-${i.theme}.png` === entry.file);
    if (image) writeFileSync(join(out, entry.file), image.bytes);
  }
}
for (const entry of manifest.clips) {
  const clip = clips.find((c) => c.id === entry.id);
  if (!clip) continue;
  writeFileSync(join(out, entry.file), clip.video);
  writeFileSync(join(out, entry.poster.file), clip.poster);
  writeFileSync(join(out, entry.captions.file), clip.captions);
}
writeFileSync(join(out, SHOTS_MANIFEST), manifestJson(manifest));
process.stdout.write(
  `${command}: ${manifest.images.length} images and ${manifest.clips.length} clips in ${out}\n`,
);
