// Usage: node tools/docs-site/src/cli/landing.ts [--source docs/landing] [--index tools/docs-site/dist/index.json]
//        [--out tools/docs-site/dist-landing]
// Renders the public landing page (WP-1001) against the guide's page index, so run `pnpm docs:build`
// first. Any problem, such as a broken link, an unsafe SVG, a bad clip, an asset over budget or a
// forbidden release phrase, fails the build and writes nothing.
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildLanding, readGuideIndex, writeLanding } from '../landing/build.ts';

const { values } = parseArgs({
  options: {
    source: {
      type: 'string',
      default: fileURLToPath(new URL('../../../../docs/landing', import.meta.url)),
    },
    index: {
      type: 'string',
      default: fileURLToPath(new URL('../../dist/index.json', import.meta.url)),
    },
    out: { type: 'string', default: fileURLToPath(new URL('../../dist-landing', import.meta.url)) },
  },
});

const index = readGuideIndex(values.index);
const build =
  'problem' in index
    ? { problems: [index.problem], report: [], externalLinks: [], files: new Map() }
    : buildLanding(values.source, index.pages);
if (build.problems.length > 0) {
  process.stderr.write(
    `landing build failed:\n${build.problems.map((p) => `  ${p}`).join('\n')}\n`,
  );
  process.exitCode = 1;
} else {
  writeLanding(build, values.out);
  process.stdout.write(`landing: ${build.files.size} files written to ${values.out}\n`);
  for (const line of build.report) process.stdout.write(`  ${line}\n`);
  process.stdout.write(`${build.externalLinks.length} external links (not fetched)\n`);
  for (const note of build.externalLinks) {
    process.stdout.write(`  ${note.source}:${note.line} ${note.target}\n`);
  }
}
