// Usage: pnpm --filter @spur/web run codegen
// Writes src/generated/landing-site.json: the public landing page in docs/landing, built by
// tools/docs-site against the guide's page index (the files `pnpm landing:build` writes to
// dist-landing/, base64 by path), which the console serves under /welcome (WP-1004, Q-1160), beside
// the guide under /docs. Git-ignored; rebuilt before typecheck, test and build, like the other
// generated files. Any landing build problem, such as a broken guide link, fails codegen.
// WP-1006 (SPEC-Q-1259): the clips are not embedded. They are copied, under their content-hashed
// names, to public/welcome/assets/clips/ (git-ignored), which Next.js serves as static files and
// the AWS build uploads to the assets bucket, behind CloudFront's clips behaviour.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface PageIndexEntry {
  path: string;
  source: string;
  title: string;
  anchors: string[];
}

// The builders run from their own folder, so their dependencies resolve there. A computed
// specifier keeps tsc from type-checking tools/docs-site with the console's settings.
const docsSite = new URL('../../../tools/docs-site/src/', import.meta.url);
const { buildSite } = (await import(new URL('site.ts', docsSite).href)) as {
  buildSite(guideDir: string): { index: { pages: PageIndexEntry[] }; problems: string[] };
};
const { buildLanding } = (await import(new URL('landing/build.ts', docsSite).href)) as {
  buildLanding(
    sourceDir: string,
    pages: readonly PageIndexEntry[],
  ): { files: Map<string, Buffer>; problems: string[] };
};

const guide = buildSite(fileURLToPath(new URL('../../../docs/guide', import.meta.url)));
const landing =
  guide.problems.length > 0
    ? { files: new Map<string, Buffer>(), problems: guide.problems }
    : buildLanding(
        fileURLToPath(new URL('../../../docs/landing', import.meta.url)),
        guide.index.pages,
      );
// WP-1006: the landing capture runs this codegen on its own stack before it writes the set the
// landing build checks, so a set from before a change to those checks (such as the first
// narrated set) would stop it from ever making a new one. Only under the capture, which sets
// LANDING_SHOTS_STAGE and never runs in CI (the workflow check refuses the name), the problems
// are printed and the page is left empty: the capture does not visit /welcome.
const capturing = process.env.LANDING_SHOTS_STAGE !== undefined;
if (landing.problems.length > 0 && capturing) {
  process.stderr.write(
    `landing build problems ignored under the capture; /welcome is empty:\n${landing.problems.map((p) => `  ${p}`).join('\n')}\n`,
  );
  landing.files.clear();
} else if (landing.problems.length > 0) {
  process.stderr.write(
    `landing build failed:\n${landing.problems.map((p) => `  ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
/** A clip: served from public/, never embedded in the server (SPEC-Q-1259). */
const isClip = (name: string) => name.endsWith('.webm');
// The build's own file list (manifest.json) is build output, not a page asset, so it is not served.
const files = Object.fromEntries(
  [...landing.files]
    .filter(([name]) => name !== 'manifest.json' && !isClip(name))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, bytes]) => [name, bytes.toString('base64')]),
);
const out = new URL('../src/generated/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('landing-site.json', out), `${JSON.stringify({ files })}\n`);
// The clips folder is rewritten whole, so a clip from an earlier build does not stay.
const publicWelcome = new URL('../public/welcome/', import.meta.url);
rmSync(new URL('assets/clips/', publicWelcome), { recursive: true, force: true });
const clips = [...landing.files].filter(([name]) => isClip(name));
for (const [name, bytes] of clips) {
  const target = new URL(name, publicWelcome);
  mkdirSync(new URL('./', target), { recursive: true });
  writeFileSync(target, bytes);
}
process.stdout.write(
  `Landing page: ${Object.keys(files).length} files served under /welcome, ${clips.length} clips in public/welcome\n`,
);
