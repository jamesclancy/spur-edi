import { describe, expect, it } from 'vitest';
import { checkCiWorkflow, checkVerifyPipeline } from '../src/pipeline.ts';
import { readRepoFile } from './helpers.ts';

const rootPackage = (): unknown => JSON.parse(readRepoFile('package.json'));
const turbo = (): unknown => JSON.parse(readRepoFile('turbo.json'));

type Pkg = { scripts: Record<string, string> };
type Turbo = { tasks: Record<string, unknown> };

const withVerify = (verify: string): Pkg => {
  const pkg = rootPackage() as Pkg;
  return { ...pkg, scripts: { ...pkg.scripts, verify } };
};

describe('verify pipeline', () => {
  it('REQ-CON-010 pnpm verify runs typecheck, lint, unit tests, contract checks and the license gate', () => {
    expect(checkVerifyPipeline(rootPackage(), turbo())).toEqual([]);
  });

  it.each(['typecheck', 'lint', 'test', 'test:contract'])(
    'REQ-CON-010 removing %s from pnpm verify fails the pipeline check',
    (task) => {
      const pkg = rootPackage() as Pkg;
      const verify = (pkg.scripts.verify ?? '').replace(new RegExp(`(?<=\\s)${task}(?=\\s|$)`), '');
      expect(verify).not.toBe(pkg.scripts.verify);
      expect(checkVerifyPipeline(withVerify(verify), turbo())).not.toEqual([]);
    },
  );

  it.each(['license:check', 'repo:check'])(
    'REQ-CON-010 removing %s from pnpm verify fails the pipeline check',
    (script) => {
      const pkg = rootPackage() as Pkg;
      const verify = (pkg.scripts.verify ?? '').replace(` && pnpm run ${script}`, '');
      expect(verify).not.toBe(pkg.scripts.verify);
      expect(checkVerifyPipeline(withVerify(verify), turbo())).not.toEqual([]);
    },
  );

  it.each(['typecheck', 'test', 'test:contract', 'build', '//#lint'])(
    'REQ-CON-010 removing the %s task from turbo.json fails the pipeline check',
    (task) => {
      const config = structuredClone(turbo()) as Turbo;
      delete config.tasks[task];
      expect(checkVerifyPipeline(rootPackage(), config)).not.toEqual([]);
    },
  );

  it.each([
    'verify',
    'typecheck',
    'lint',
    'format',
    'test',
    'test:contract',
    'license:check',
    'repo:check',
    'verify:shard',
  ])('REQ-CON-010 removing the root %s script fails the pipeline check', (script) => {
    const pkg = structuredClone(rootPackage()) as Pkg;
    delete pkg.scripts[script];
    expect(checkVerifyPipeline(pkg, turbo())).not.toEqual([]);
  });

  it('REQ-CON-010 a root lint script that is not Biome fails the pipeline check', () => {
    const pkg = structuredClone(rootPackage()) as Pkg;
    pkg.scripts.lint = 'echo ok';
    expect(checkVerifyPipeline(pkg, turbo())).not.toEqual([]);
  });

  it('REQ-CON-010 pipeline check rejects malformed package.json and turbo.json', () => {
    expect(checkVerifyPipeline({}, {})).not.toEqual([]);
  });
});

describe('CI workflow', () => {
  const workflow = readRepoFile('.github/workflows/ci.yml');

  it('REQ-CON-010 section 17 gates 1, 6, 7 CI runs verify, osv-scanner, commitlint and the attribution check on pull requests', () => {
    expect(checkCiWorkflow(workflow)).toEqual([]);
  });

  it.each([
    ['pull_request:', 'on: pull_request trigger'],
    ['fromJSON(needs.plan.outputs.verify_shards)', 'the planned verify shards'],
    ['run: node tools/repo-checks/src/cli/ci-plan.ts', 'the CI plan'],
    ['pnpm run verify:shard', 'the verify shard script'],
    ['google/osv-scanner-action', 'osv-scanner'],
    ['pnpm exec commitlint --from', 'commitlint over PR commits'],
    ['PR_TITLE', 'commitlint over the PR title'],
    ['attribution-check.ts', 'attribution check'],
    ['--frozen-lockfile', 'frozen lockfile install'],
  ])('REQ-CON-010 CI workflow without %s fails the workflow check', (needle) => {
    expect(checkCiWorkflow(workflow.replaceAll(needle, 'removed'))).not.toEqual([]);
  });
});
