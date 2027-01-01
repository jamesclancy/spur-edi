// Usage: pnpm landing:shots [--out docs/landing/assets] [--check] [playwright args]
// WP-1002: takes the landing page's screenshots and clips from the real console against the
// starter kit, then writes them with their manifest. Steps:
//  1. checks the shot and clip lists and that the kit holds only invented data (AC3); with
//     --check it stops there, so the lists can be checked without a stack;
//  2. builds the starter kit bundle with its folders in a temporary directory;
//  3. runs e2e/landing/capture.spec.ts through e2e/stack-run.ts, which starts its own isolated
//     stack on random ports (or reuses one: E2E_STACK_URL, see stack-run.ts);
//  4. strips each PNG to the chunks that draw it, checks every image and clip against the budget
//     (Q-1162) and the clip rules (Q-1161), and only then replaces `<out>/shots` and `<out>/clips`
//     and writes `<out>/shots/manifest.json`. On any problem it writes nothing.
// Rerun it after a change to any screen in the shot list (docs/landing/README.md). It runs locally
// only: it refuses to start the capture when CI or GITHUB_ACTIONS is set (Q-1218).
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { SHOTS_MANIFEST } from '../../../../tools/docs-site/src/landing/shots-manifest.ts';
import { ciRefusal, inventedDataProblems, kitSources, listProblems, listTexts } from './checks.ts';
import {
  buildManifest,
  type CapturedClip,
  type CapturedImage,
  capturedClipProblems,
  manifestJson,
  setBudgetProblems,
  stillProblems,
} from './manifest.ts';
import { normalisePng } from './png.ts';
import { CLIPS, KIT_ADMIN, SHOTS, TENANT_SLUG_PREFIX } from './shot-list.ts';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const web = join(repo, 'apps/web');

const { values, positionals } = parseArgs({
  options: {
    out: { type: 'string', default: join(repo, 'docs/landing/assets') },
    check: { type: 'boolean', default: false },
  },
  allowPositionals: true,
  strict: false,
});
const out = String(values.out);

function fail(problems: string[]): never {
  process.stderr.write(`landing:shots failed:\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
  process.exit(1);
}

// 1. The lists and the data, before anything starts.
const kitRoot = mkdtempSync(join(tmpdir(), 'spur-landing-kit-'));
const work = mkdtempSync(join(tmpdir(), 'spur-landing-shots-'));
const cleanup = () => {
  rmSync(kitRoot, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
};
process.on('exit', cleanup);

const preflight = [
  ...listProblems(SHOTS, CLIPS),
  ...inventedDataProblems({
    // The tenant's data before capture: the bundle it imports, folders included.
    content: kitContent({ folderRoot: kitRoot }) as unknown as Record<string, unknown[]>,
    samples: kitSources(join(repo, 'packages/starter-kit')).samples,
    texts: [...listTexts(SHOTS, CLIPS), KIT_ADMIN.email],
  }),
];
if (preflight.length > 0) fail(preflight);
if (values.check === true) {
  process.stdout.write(
    `landing:shots: ${SHOTS.length} shots and ${CLIPS.length} clips checked; the kit data is invented\n`,
  );
  process.exit(0);
}
// SPEC-Q-1218 (answered): the capture runs locally only; --check above captures nothing.
const refusal = ciRefusal(process.env);
if (refusal !== undefined) fail([refusal]);

// 2. The kit bundle, with its localdir folders under kitRoot.
const zip = join(work, 'spur-starter-kit.zip');
writeFileSync(zip, buildStarterKit({ folderRoot: kitRoot }).bytes);
const stage = join(work, 'stage');
mkdirSync(stage, { recursive: true });
const slug = `${TENANT_SLUG_PREFIX}-${randomBytes(3).toString('hex')}`;

// 3. The capture on the local stack.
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
    },
  });
  child.on('exit', (exit) => resolve(exit ?? 1));
});
if (code !== 0) fail([`the capture failed (exit ${code}); nothing was written`]);

// 4. Check, strip and write.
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
      }),
    ),
  })
  .parse(JSON.parse(readFileSync(join(stage, 'capture.json'), 'utf8')));

const problems: string[] = [];
const images: CapturedImage[] = [];
const clips: CapturedClip[] = [];
const durations = new Map<string, number>();
for (const record of records) {
  if (record.kind === 'image' && record.theme !== undefined) {
    const bytes = normalisePng(readFileSync(join(stage, record.file)));
    const shot = SHOTS.find((s) => s.id === record.id);
    if (shot) problems.push(...stillProblems(record.file, bytes, shot.viewport));
    images.push({ id: record.id, theme: record.theme, bytes });
  } else if (record.kind === 'clip' && record.poster !== undefined) {
    const video = readFileSync(join(stage, record.file));
    const poster = normalisePng(readFileSync(join(stage, record.poster)));
    const clip = CLIPS.find((c) => c.id === record.id);
    if (clip) problems.push(...stillProblems(record.poster, poster, clip.viewport));
    const checked = capturedClipProblems(record.file, video);
    process.stdout.write(
      `${record.file}: ${(video.length / 1000).toFixed(1)} KB, ${((checked.durationMs ?? 0) / 1000).toFixed(1)} s\n`,
    );
    problems.push(...checked.problems);
    if (checked.durationMs !== undefined) durations.set(record.id, checked.durationMs);
    clips.push({ id: record.id, video, poster });
  }
}
for (const shot of SHOTS) {
  for (const theme of shot.themes) {
    if (!images.some((i) => i.id === shot.id && i.theme === theme)) {
      problems.push(`shot ${shot.id} (${theme}) was not captured`);
    }
  }
}
for (const clip of CLIPS) {
  if (!clips.some((c) => c.id === clip.id)) problems.push(`clip ${clip.id} was not captured`);
}
problems.push(...setBudgetProblems(images, clips, durations));
if (problems.length > 0) fail(problems);

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const manifest = buildManifest({
  shots: SHOTS,
  clips: CLIPS,
  images,
  captured: clips,
  durations,
  kitVersion: KIT_VERSION,
  commit,
  capturedAt,
});
for (const dir of ['shots', 'clips']) {
  rmSync(join(out, dir), { recursive: true, force: true });
  mkdirSync(join(out, dir), { recursive: true });
}
for (const entry of manifest.images) {
  const image = images.find((i) => `shots/${i.id}-${i.theme}.png` === entry.file);
  if (image) writeFileSync(join(out, entry.file), image.bytes);
}
for (const entry of manifest.clips) {
  const clip = clips.find((c) => c.id === entry.id);
  if (!clip) continue;
  writeFileSync(join(out, entry.file), clip.video);
  writeFileSync(join(out, entry.poster.file), clip.poster);
}
writeFileSync(join(out, SHOTS_MANIFEST), manifestJson(manifest));
process.stdout.write(
  `landing:shots: ${manifest.images.length} images and ${manifest.clips.length} clips written to ${out}\n`,
);
