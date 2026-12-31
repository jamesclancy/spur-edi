// Usage: node tools/repo-checks/src/cli/repo-check.ts
// Runs package-json-check, todo-check, adr-check, the verify pipeline and CI workflow checks, the
// workflow guards (WP-606) and
// the REQ-CON-005 edi-arithmetic check and the Gate G7 evidence check (WP-838)
// against the repository that contains the current directory.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkAdrDirectory } from '../adr-check.ts';
import { checkEdiArithmetic } from '../edi-arithmetic-check.ts';
import { checkG7Evidence, repoReader } from '../g7-evidence-check.ts';
import { git } from '../git.ts';
import { checkWorkspacePackageJsons } from '../package-json-check.ts';
import { checkCiWorkflow, checkVerifyPipeline } from '../pipeline.ts';
import { checkWorkspaceTodos } from '../todo-check.ts';
import { checkWorkflows } from '../workflow-check.ts';

const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

const problems = [
  ...checkWorkspacePackageJsons(root).map((p) => `package-json-check: ${p.path}: ${p.problem}`),
  ...checkWorkspaceTodos(root).map(
    (f) => `todo-check: ${f.path}:${f.line}: marker without a WP-xxx or Q-xxx id: ${f.text}`,
  ),
  ...checkAdrDirectory(join(root, 'specs/adr')).map(
    (p) => `adr-check: specs/adr/${p.path}: ${p.problem}`,
  ),
  ...checkVerifyPipeline(JSON.parse(read('package.json')), JSON.parse(read('turbo.json'))).map(
    (p) => `pipeline-check: ${p}`,
  ),
  ...checkCiWorkflow(read('.github/workflows/ci.yml')).map((p) => `pipeline-check: ${p}`),
  ...checkWorkflows(
    readdirSync(join(root, '.github/workflows'))
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => ({ name, text: read(`.github/workflows/${name}`) })),
  ).map((p) => `workflow-check: ${p}`),
  ...checkEdiArithmetic(root).map(
    (f) =>
      `edi-arithmetic-check: ${f.path}:${f.line}:${f.column}: "${f.operator}" on a branded EDI value; use Decimal methods (REQ-CON-005)`,
  ),
  ...checkG7Evidence(repoReader(root)).map((p) => `g7-evidence-check: ${p}`),
];

if (problems.length > 0) {
  process.stderr.write(`Repository checks failed:\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    'Repository checks passed: package.json files, markers, ADRs, verify pipeline, CI workflow, workflow guards, EDI arithmetic, G7 evidence.\n',
  );
}
