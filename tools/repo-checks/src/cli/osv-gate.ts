// Usage: node tools/repo-checks/src/cli/osv-gate.ts <osv-scanner-results.json> [--exceptions file.json]
// Fails on high or critical findings (CVSS >= 7.0, or unknown severity) not listed
// with a reason in tools/repo-checks/osv-exceptions.json.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkOsvFindings, parseOsvExceptions, parseOsvReport } from '../osv-gate.ts';

const { values, positionals } = parseArgs({
  options: {
    exceptions: {
      type: 'string',
      default: fileURLToPath(new URL('../../osv-exceptions.json', import.meta.url)),
    },
  },
  allowPositionals: true,
});

const [input] = positionals;
if (input === undefined) {
  process.stderr.write('osv-gate: pass the osv-scanner JSON results file\n');
  process.exit(2);
}

const report = parseOsvReport(JSON.parse(readFileSync(input, 'utf8')));
const exceptions = parseOsvExceptions(JSON.parse(readFileSync(values.exceptions, 'utf8')));
const findings = checkOsvFindings(report, exceptions);

if (findings.length > 0) {
  const lines = findings.map((f) => `  ${f.package}: ${f.ids.join(', ')} (severity ${f.severity})`);
  process.stderr.write(
    `osv gate failed: high or critical findings without a recorded exception (section 17 gate 6):\n${lines.join('\n')}\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write('osv gate passed: no unexcepted high or critical findings.\n');
}
