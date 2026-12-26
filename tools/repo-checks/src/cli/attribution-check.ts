// Usage:
//   node tools/repo-checks/src/cli/attribution-check.ts <revision-range>   e.g. origin/main..HEAD
//   node tools/repo-checks/src/cli/attribution-check.ts --stdin            checks a PR title or body
// SPUR_PR_AUTHOR: the PR author's login, set by CI in a PR (CR-045). Unset means no PR context.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { checkCommitRange, checkText } from '../attribution-check.ts';

const { values, positionals } = parseArgs({
  options: { stdin: { type: 'boolean', default: false } },
  allowPositionals: true,
});

let problems: string[];
if (values.stdin) {
  problems = checkText(readFileSync(0, 'utf8'));
} else {
  const [range] = positionals;
  if (range === undefined) {
    process.stderr.write('attribution-check: pass a revision range (base..head) or --stdin\n');
    process.exit(2);
  }
  const prAuthor = process.env.SPUR_PR_AUTHOR;
  problems = checkCommitRange(range, process.cwd(), { prAuthor }).flatMap((f) =>
    f.problems.map((p) => `${f.sha.slice(0, 12)}: ${p}`),
  );
}

if (problems.length > 0) {
  process.stderr.write(
    `Attribution check failed (section 17 gate 7, REQ-CON-009):\n${problems.map((p) => `  ${p}`).join('\n')}\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write('Attribution check passed.\n');
}
