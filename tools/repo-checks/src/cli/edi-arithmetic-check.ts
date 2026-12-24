// Usage: node tools/repo-checks/src/cli/edi-arithmetic-check.ts [repository root]
// Runs only the REQ-CON-005 edi-arithmetic check (repo-check.ts runs it with the other checks)
// and prints the findings as a JSON array. Exits 1 when there is any finding.
// The repo-checks tests run it in a child process: under Vitest's V8 coverage the TypeScript
// compiler runs about six times slower, which on a busy CI runner passed the test timeout.
import { resolve } from 'node:path';
import { checkEdiArithmetic } from '../edi-arithmetic-check.ts';
import { git } from '../git.ts';

const root = resolve(
  process.argv[2] ?? git(['rev-parse', '--show-toplevel'], process.cwd()).trim(),
);
const findings = checkEdiArithmetic(root);
process.stdout.write(`${JSON.stringify(findings)}\n`);
if (findings.length > 0) process.exitCode = 1;
