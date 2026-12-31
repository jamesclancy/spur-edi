// Usage: node tools/docs-site/src/cli/build.ts [--guide docs/guide] [--out tools/docs-site/dist]
// Renders the user guide to static HTML (WP-901). Any problem, such as a broken link or anchor,
// a page missing from nav.yaml or a nav entry without a page, fails the build and writes nothing.
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildSite, writeSite } from '../site.ts';

const { values } = parseArgs({
  options: {
    guide: {
      type: 'string',
      default: fileURLToPath(new URL('../../../../docs/guide', import.meta.url)),
    },
    out: { type: 'string', default: fileURLToPath(new URL('../../dist', import.meta.url)) },
  },
});

const build = buildSite(values.guide);
for (const note of build.droppedLinks) {
  process.stderr.write(`warning: ${note.source}:${note.line}: link "${note.target}" dropped\n`);
}
if (build.problems.length > 0) {
  process.stderr.write(`docs build failed:\n${build.problems.map((p) => `  ${p}`).join('\n')}\n`);
  process.exitCode = 1;
} else {
  writeSite(build, values.out);
  const external = build.index.externalLinks;
  process.stdout.write(
    `docs: ${build.index.pages.length} pages written to ${values.out}; ${build.planned.length} planned pages left out; ${external.length} external links (not fetched)\n`,
  );
  for (const note of external)
    process.stdout.write(`  ${note.source}:${note.line} ${note.target}\n`);
}
