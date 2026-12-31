// Usage: node tools/docs-site/src/cli/gen.ts [--guide docs/guide] [--check]
// Writes the generated reference pages under docs/guide/reference from the settings schemas and
// the error catalogue (WP-903). With --check it writes nothing and exits non-zero when the
// committed pages are out of date.
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkReference, writeReference } from '../reference/check.ts';
import { generateReference } from '../reference/generate.ts';
import { loadReferenceInput } from '../reference/source.ts';

const { values } = parseArgs({
  options: {
    guide: {
      type: 'string',
      default: fileURLToPath(new URL('../../../../docs/guide', import.meta.url)),
    },
    check: { type: 'boolean', default: false },
  },
});

const files = generateReference(loadReferenceInput());
if (values.check) {
  const problems = checkReference(values.guide, files);
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`docs: ${files.size} reference pages are current\n`);
  }
} else {
  writeReference(values.guide, files);
  process.stdout.write(`docs: ${files.size} reference pages written under ${values.guide}\n`);
}
