// Usage: node tools/repo-checks/src/cli/license-check.ts [--input licenses.json] [--exceptions file.json]
// Without --input it runs `pnpm licenses list --json`, which covers production and
// development dependencies of every workspace package.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  checkLicenses,
  formatLicenseViolations,
  parseLicenseExceptions,
  parsePnpmLicenses,
} from '../license-check.ts';

const { values } = parseArgs({
  options: {
    input: { type: 'string' },
    exceptions: {
      type: 'string',
      default: fileURLToPath(new URL('../../license-exceptions.json', import.meta.url)),
    },
  },
});

const raw =
  values.input === undefined
    ? execFileSync('pnpm', ['licenses', 'list', '--json'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
    : readFileSync(values.input, 'utf8');

const deps = parsePnpmLicenses(JSON.parse(raw));
const exceptions = parseLicenseExceptions(JSON.parse(readFileSync(values.exceptions, 'utf8')));
const violations = checkLicenses(deps, exceptions);

if (violations.length > 0) {
  process.stderr.write(`${formatLicenseViolations(violations)}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`License gate passed: ${deps.length} package versions checked.\n`);
}
