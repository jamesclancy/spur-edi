// Usage: pnpm --filter @spur/web run codegen
// Writes src/generated/docs-site.json: the user guide in docs/guide, built by tools/docs-site
// (pages, stylesheet and index.json by path), which the console serves under /docs
// (WP-910, Q-1123). Git-ignored; rebuilt before typecheck, test and build, like the other
// generated files. Any guide build problem, such as a broken link, fails codegen.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface SiteBuild {
  files: Map<string, string>;
  problems: string[];
}

// The guide builder runs from its own folder, so its one dependency (`marked`) resolves there. A
// computed specifier keeps tsc from type-checking tools/docs-site with the console's settings.
const builder = new URL('../../../tools/docs-site/src/site.ts', import.meta.url).href;
const { buildSite } = (await import(builder)) as { buildSite(guideDir: string): SiteBuild };
const guide = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const build = buildSite(guide);
if (build.problems.length > 0) {
  process.stderr.write(`docs build failed:\n${build.problems.map((p) => `  ${p}`).join('\n')}\n`);
  process.exit(1);
}
const out = new URL('../src/generated/', import.meta.url);
mkdirSync(out, { recursive: true });
const files = Object.fromEntries([...build.files].sort(([a], [b]) => (a < b ? -1 : 1)));
writeFileSync(new URL('docs-site.json', out), `${JSON.stringify({ files })}\n`);
process.stdout.write(`Guide: ${build.files.size} files served under /docs\n`);
