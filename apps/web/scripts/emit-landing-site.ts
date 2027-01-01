// Usage: pnpm --filter @spur/web run codegen
// Writes src/generated/landing-site.json: the public landing page in docs/landing, built by
// tools/docs-site against the guide's page index (the files `pnpm landing:build` writes to
// dist-landing/, base64 by path), which the console serves under /welcome (WP-1004, Q-1160), beside
// the guide under /docs. Git-ignored; rebuilt before typecheck, test and build, like the other
// generated files. Any landing build problem, such as a broken guide link, fails codegen.
import { mkdirSync, writeFileSync } from 'node:fs';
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
if (landing.problems.length > 0) {
  process.stderr.write(
    `landing build failed:\n${landing.problems.map((p) => `  ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
// The build's own file list (manifest.json) is build output, not a page asset, so it is not served.
const files = Object.fromEntries(
  [...landing.files]
    .filter(([name]) => name !== 'manifest.json')
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, bytes]) => [name, bytes.toString('base64')]),
);
const out = new URL('../src/generated/', import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL('landing-site.json', out), `${JSON.stringify({ files })}\n`);
process.stdout.write(`Landing page: ${Object.keys(files).length} files served under /welcome\n`);
