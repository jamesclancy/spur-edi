import { parse } from 'yaml';
import { z } from 'zod';

/**
 * WP-606 deliverable 7: the GitHub Actions workflows' guards (section 16, Q-690, REQ-SEC-010).
 *
 * Every workflow: third-party actions pinned to a full commit SHA with a version comment (which
 * Dependabot updates with the SHA, CR-045); no `pull_request_target`; `id-token: write` and the
 * AWS credentials action only in the deploy jobs of `deploy.yml`; a pull request workflow names
 * no secret but `GITHUB_TOKEN` and no AWS key.
 *
 * `deploy.yml`: push to main and `v*` tags only; workflow permissions `contents: read`; a job
 * that says why nothing deployed while `SPUR_DEPLOY_ENABLED` is not `true`; jobs `test`
 * (main), `staging` and `prod` (tags, prod after staging) in their GitHub environments, each
 * checking the flag, assuming its role through OIDC only, building a CycloneDX SBOM before it
 * holds credentials, and running `migrate`, failing on its error, after the data stacks deploy
 * and before the new code is switched in. No secrets and no `set -x`.
 */

export interface WorkflowFile {
  /** The file name under .github/workflows, such as `deploy.yml`. */
  name: string;
  text: string;
}

export const DEPLOY_WORKFLOW = 'deploy.yml';
const ENABLED = "vars.SPUR_DEPLOY_ENABLED == 'true'";
const DISABLED = "vars.SPUR_DEPLOY_ENABLED != 'true'";
const AWS_CREDENTIALS_ACTION = 'aws-actions/configure-aws-credentials';

/** The deploy jobs: environment, the ref condition, and the job each must wait for. */
const DEPLOY_JOBS = {
  test: { ref: "github.ref == 'refs/heads/main'", needs: undefined },
  staging: { ref: "startsWith(github.ref, 'refs/tags/v')", needs: undefined },
  prod: { ref: "startsWith(github.ref, 'refs/tags/v')", needs: 'staging' },
} as const;

const stepSchema = z.looseObject({
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  if: z.unknown().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  'continue-on-error': z.unknown().optional(),
});
type Step = z.infer<typeof stepSchema>;

const jobSchema = z.looseObject({
  if: z.unknown().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  environment: z.union([z.string(), z.looseObject({ name: z.string() })]).optional(),
  permissions: z.unknown().optional(),
  steps: z.array(stepSchema).optional(),
});
type Job = z.infer<typeof jobSchema>;

const workflowSchema = z.looseObject({
  on: z.unknown(),
  permissions: z.unknown().optional(),
  jobs: z.record(z.string(), jobSchema),
});
type Workflow = z.infer<typeof workflowSchema>;

const asList = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** The trigger names of `on`, in any of its three forms. */
function triggersOf(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.map(String);
  if (typeof on === 'object' && on !== null) return Object.keys(on);
  return [];
}

const grantsIdToken = (permissions: unknown): boolean =>
  permissions === 'write-all' ||
  (typeof permissions === 'object' &&
    permissions !== null &&
    (permissions as Record<string, unknown>)['id-token'] === 'write');

const environmentOf = (job: Job): string | undefined =>
  typeof job.environment === 'string' ? job.environment : job.environment?.name;

const usesAction = (step: Step, action: string) =>
  step.uses === action || step.uses?.startsWith(`${action}@`) === true;

/** `uses:` lines: a SHA and a `# vX` comment, so Dependabot can update both (CR-045). */
function checkPins(file: WorkflowFile): string[] {
  const problems: string[] = [];
  for (const line of file.text.split('\n')) {
    const match = /^\s*(?:-\s+)?uses:\s*['"]?([^\s'"#]+)['"]?\s*(#.*)?$/.exec(line);
    if (match === null) continue;
    const [, action = '', comment] = match;
    if (action.startsWith('./') || action.startsWith('docker://')) continue;
    if (!/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(action)) {
      problems.push(`${file.name}: ${action} is not pinned to a full commit SHA`);
    } else if (comment === undefined || !/^#\s*v\d/.test(comment)) {
      problems.push(`${file.name}: ${action} needs a version comment (# vX.Y.Z) for Dependabot`);
    }
  }
  return problems;
}

/** Rules for every workflow (Q-690, AC8). */
function checkAnyWorkflow(file: WorkflowFile, workflow: Workflow): string[] {
  const problems: string[] = [];
  const triggers = triggersOf(workflow.on);
  if (triggers.includes('pull_request_target')) {
    problems.push(
      `${file.name}: pull_request_target runs fork code with secrets; use pull_request`,
    );
  }
  const deploy = file.name === DEPLOY_WORKFLOW;
  if (!deploy && grantsIdToken(workflow.permissions)) {
    problems.push(`${file.name}: workflow permissions grant id-token: write`);
  }
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const deployJob = deploy && id in DEPLOY_JOBS;
    if (!deployJob && grantsIdToken(job.permissions)) {
      problems.push(`${file.name}: job ${id} requests id-token: write; only deploy jobs may`);
    }
    if (!deployJob && (job.steps ?? []).some((s) => usesAction(s, AWS_CREDENTIALS_ACTION))) {
      problems.push(`${file.name}: job ${id} assumes an AWS role; only deploy jobs may`);
    }
  }
  if (triggers.includes('pull_request') || triggers.includes('merge_group')) {
    const secrets = [...file.text.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)]
      .map((m) => m[1])
      .filter((name) => name !== 'GITHUB_TOKEN');
    for (const name of new Set(secrets)) {
      problems.push(`${file.name}: a pull request workflow names the secret ${name}`);
    }
    if (
      /AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|aws-access-key-id|aws-secret-access-key/.test(
        file.text,
      )
    ) {
      problems.push(`${file.name}: a pull request workflow names AWS keys`);
    }
  }
  return problems;
}

const isMigrateDeploy = (s: Step) =>
  /\bcdk deploy\b/.test(s.run ?? '') &&
  /-migrate\b/.test(s.run ?? '') &&
  !/--all\b/.test(s.run ?? '');
const isMigrateInvoke = (s: Step) =>
  /\baws lambda invoke\b/.test(s.run ?? '') && /-migrate\b/.test(s.run ?? '');
const isSwitch = (s: Step) => /\bcdk deploy\b/.test(s.run ?? '') && /--all\b/.test(s.run ?? '');

/** One deploy job (AC6, AC7, REQ-SEC-010). */
function checkDeployJob(id: keyof typeof DEPLOY_JOBS, job: Job | undefined): string[] {
  const where = `${DEPLOY_WORKFLOW}: job ${id}`;
  if (job === undefined) return [`${where} is missing`];
  const problems: string[] = [];
  const rule = DEPLOY_JOBS[id];
  const condition = typeof job.if === 'string' ? job.if : '';
  if (!condition.includes(ENABLED)) {
    problems.push(`${where} must run only if ${ENABLED} (SPUR_DEPLOY_ENABLED, Q-690)`);
  }
  if (!condition.includes(rule.ref)) problems.push(`${where} must run only if ${rule.ref}`);
  if (environmentOf(job) !== id) {
    problems.push(`${where} must run in the GitHub environment ${id} (environment ${id})`);
  }
  if (rule.needs !== undefined && !asList(job.needs).includes(rule.needs)) {
    problems.push(`${where} needs ${rule.needs}: it deploys only after ${rule.needs} succeeded`);
  }
  const permissions = job.permissions as Record<string, unknown> | undefined;
  if (
    typeof permissions !== 'object' ||
    permissions === null ||
    Object.keys(permissions).sort().join(',') !== 'contents,id-token' ||
    permissions.contents !== 'read' ||
    permissions['id-token'] !== 'write'
  ) {
    problems.push(`${where} permissions must be exactly contents: read and id-token: write`);
  }

  const steps = job.steps ?? [];
  const index = (test: (s: Step) => boolean) => steps.findIndex(test);
  const credentials = index((s) => usesAction(s, AWS_CREDENTIALS_ACTION));
  const credentialStep = steps[credentials];
  if (
    credentialStep === undefined ||
    typeof credentialStep.with?.['role-to-assume'] !== 'string' ||
    ['aws-access-key-id', 'aws-secret-access-key', 'aws-session-token'].some(
      (key) => credentialStep.with?.[key] !== undefined,
    )
  ) {
    problems.push(`${where} must assume its role through OIDC (role-to-assume, no keys)`);
  }
  const sbom = index(
    (s) =>
      s.uses?.startsWith('anchore/sbom-action@') === true && s.with?.format === 'cyclonedx-json',
  );
  if (sbom === -1 || (credentials !== -1 && sbom > credentials)) {
    problems.push(`${where} must build a CycloneDX SBOM before it assumes the AWS role`);
  }

  const deployMigrate = index(isMigrateDeploy);
  const invoke = index(isMigrateInvoke);
  const switchIn = index(isSwitch);
  if (deployMigrate === -1 || invoke === -1 || switchIn === -1) {
    problems.push(`${where} must deploy migrate, run migrate, then deploy --all`);
    return problems;
  }
  const firstDeploy = index((s) => /\bcdk deploy\b/.test(s.run ?? ''));
  if (!(credentials < deployMigrate && deployMigrate < invoke && invoke < switchIn)) {
    problems.push(`${where} must run migrate before the new code is switched in (deploy --all)`);
  } else if (firstDeploy !== deployMigrate) {
    problems.push(`${where} must deploy only the migrate stack before migrate runs`);
  }
  const run = steps[invoke];
  if (
    run === undefined ||
    run['continue-on-error'] !== undefined ||
    !/\.FunctionError\b/.test(run.run ?? '') ||
    !/\bexit 1\b/.test(run.run ?? '')
  ) {
    problems.push(`${where}: a failed migrate must fail the job (check FunctionError, exit 1)`);
  }
  for (const [name, step] of [
    ['migrate deploy', steps[deployMigrate]],
    ['migrate', run],
    ['switch', steps[switchIn]],
  ] as const) {
    if (step?.if !== undefined) problems.push(`${where}: the ${name} step must not be conditional`);
  }
  return problems;
}

/** The deploy workflow (section 16, Q-690). */
function checkDeployWorkflow(file: WorkflowFile, workflow: Workflow): string[] {
  const problems: string[] = [];
  const on = workflow.on as Record<string, unknown> | undefined;
  const triggers = triggersOf(workflow.on);
  if (triggers.join(',') !== 'push') {
    problems.push(`${DEPLOY_WORKFLOW}: triggers must be push only, not ${triggers.join(', ')}`);
  } else {
    const push = (on?.push ?? {}) as { branches?: unknown; tags?: unknown };
    if (JSON.stringify(push.branches) !== '["main"]' || JSON.stringify(push.tags) !== '["v*"]') {
      problems.push(`${DEPLOY_WORKFLOW}: push must be branches [main] and tags ['v*'] only`);
    }
  }
  if (JSON.stringify(workflow.permissions) !== '{"contents":"read"}') {
    problems.push(`${DEPLOY_WORKFLOW}: workflow permissions must be exactly contents: read`);
  }
  if (/secrets\./.test(file.text)) {
    problems.push(`${DEPLOY_WORKFLOW}: names a secret; deploy jobs use OIDC and variables only`);
  }
  if (/\bset -[a-z]*x/.test(file.text)) {
    problems.push(`${DEPLOY_WORKFLOW}: set -x would print values into the log`);
  }
  const notice = Object.values(workflow.jobs).some(
    (job) =>
      typeof job.if === 'string' &&
      job.if.includes(DISABLED) &&
      !grantsIdToken(job.permissions) &&
      (job.steps ?? []).some((s) => (s.run ?? '').includes('::notice')),
  );
  if (!notice) {
    problems.push(`${DEPLOY_WORKFLOW}: a job must print a ::notice when ${DISABLED}`);
  }
  for (const id of Object.keys(DEPLOY_JOBS) as (keyof typeof DEPLOY_JOBS)[]) {
    problems.push(...checkDeployJob(id, workflow.jobs[id]));
  }
  return problems;
}

/** Problems across the repository's workflows; empty when they follow the rules. */
export function checkWorkflows(files: readonly WorkflowFile[]): string[] {
  const problems: string[] = [];
  let deploy = false;
  for (const file of files) {
    let workflow: Workflow;
    try {
      workflow = workflowSchema.parse(parse(file.text));
    } catch {
      problems.push(`${file.name}: not a workflow (YAML with on and jobs)`);
      continue;
    }
    problems.push(...checkPins(file), ...checkAnyWorkflow(file, workflow));
    if (file.name === DEPLOY_WORKFLOW) {
      deploy = true;
      problems.push(...checkDeployWorkflow(file, workflow));
    }
  }
  if (!deploy) problems.push(`${DEPLOY_WORKFLOW}: missing`);
  return problems;
}
