import { parse } from 'yaml';
import { z } from 'zod';

/**
 * WP-606 deliverable 7: the GitHub Actions workflows' guards (section 16, Q-690, REQ-SEC-010).
 *
 * Every workflow: third-party actions pinned to a full commit SHA with a version comment (which
 * Dependabot updates with the SHA, CR-045); no `pull_request_target`; `id-token: write` and the
 * AWS credentials action only in the deploy jobs of `deploy.yml`; a pull request workflow names
 * no secret but `GITHUB_TOKEN` and no AWS key; no `run:` script holds an expression that names a
 * context (`github`, `inputs`, `env`, `secrets`, `vars`, `steps`, `needs`, `matrix`) anywhere,
 * even inside a function such as `format()` or `toJSON()`, and neither does the `script` of an
 * `actions/github-script` step (script injection), so such values go through `env:`.
 *
 * `deploy.yml`: push to main and `v*` tags only; each deploy job's `if` exactly the enable flag and
 * its ref, a concurrency group per environment that never cancels, staging and prod refusing a
 * tag whose commit is not on main; workflow permissions `contents: read`; a job
 * that says why nothing deployed while `SPUR_DEPLOY_ENABLED` is not `true`; jobs `test`
 * (main), `staging` and `prod` (tags, prod after staging) in their GitHub environments, each
 * checking the flag, assuming its role through OIDC only, building a CycloneDX SBOM before it
 * holds credentials, and running `migrate` synchronously, failing on its error, after the data stacks deploy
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
/** Each `${{ … }}` expression in a text; group 1 is its body. */
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;
/**
 * A context an attacker can shape, or whose value should reach a script only through `env:`,
 * named anywhere in an expression body: as a whole word (not part of `runner.os` or
 * `my-steps`), followed by property access, an index or nothing (`toJSON(github)`). Context
 * names are case-insensitive in Actions expressions.
 */
const RUN_CONTEXT = /(?<![\w.-])(?:github|inputs|env|secrets|vars|steps|needs|matrix)(?![\w-])/i;
const AWS_CREDENTIALS_ACTION = 'aws-actions/configure-aws-credentials';
const GITHUB_SCRIPT_ACTION = 'actions/github-script';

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
  concurrency: z.unknown().optional(),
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

/** The `with: script:` input of a step, if it is text. */
const scriptInput = (step: Step): string => {
  const input = step.with?.script;
  return typeof input === 'string' ? input : '';
};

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

/**
 * The landing capture (WP-1002, Q-1218) runs locally only, with `pnpm landing:shots` or, for the
 * narrated clips, `pnpm landing:clips` (WP-1006): no workflow may name its scripts, its Playwright
 * config or spec, the local voice, or the stack runner's config switch.
 */
const LANDING_CAPTURE =
  /landing:(?:shots|clips)|e2e\/landing\/(?:shots|capture)|capture\.spec|playwright\.landing\.config|E2E_STACK_CONFIG|LANDING_SHOTS_|LANDING_VOICE_|landing-voice/;

function checkLandingCapture(file: WorkflowFile): string[] {
  const found = LANDING_CAPTURE.exec(file.text);
  return found === null
    ? []
    : [`${file.name}: runs the landing capture (${found[0]}); it runs locally only (Q-1218)`];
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
  for (const [id, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      // A `run:` script, and the script an `actions/github-script` step evaluates, are code.
      const script = usesAction(step, GITHUB_SCRIPT_ACTION) ? scriptInput(step) : '';
      const found = [...`${step.run ?? ''}\n${script}`.matchAll(EXPRESSION)].find((m) =>
        RUN_CONTEXT.test(m[1] ?? ''),
      );
      if (found !== undefined) {
        problems.push(
          `${file.name}: job ${id} puts ${found[0]} in a run script; pass it through env: instead`,
        );
      }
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
  // Exactly the flag and the ref, whitespace aside: no `||`, no extra term (Q-690).
  const expected = `${ENABLED} && ${rule.ref}`;
  const condition = typeof job.if === 'string' ? job.if.replace(/\s+/g, ' ').trim() : '';
  if (condition !== expected) {
    problems.push(`${where} must run only if ${expected} (SPUR_DEPLOY_ENABLED, Q-690)`);
  }
  // One deploy per environment at a time, and a running one is never cancelled half-way.
  const concurrency = job.concurrency as Record<string, unknown> | undefined;
  if (
    typeof concurrency !== 'object' ||
    concurrency === null ||
    typeof concurrency.group !== 'string' ||
    !concurrency.group.includes(id) ||
    concurrency['cancel-in-progress'] !== false
  ) {
    problems.push(
      `${where} needs a concurrency group of its own environment with cancel-in-progress: false`,
    );
  }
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

  if (rule.ref.includes('refs/tags/')) {
    // A tag run uses the tagged commit's workflow: refuse commits that never reached main.
    const guard = index(
      (s) =>
        /\bgit merge-base --is-ancestor\b/.test(s.run ?? '') &&
        /origin\/main\b/.test(s.run ?? '') &&
        /\bexit 1\b/.test(s.run ?? '') &&
        s.if === undefined &&
        s['continue-on-error'] === undefined,
    );
    if (guard === -1 || credentials === -1 || guard > credentials) {
      problems.push(`${where} must refuse a tag whose commit is not on main, before credentials`);
    }
    const checkout = steps.find((s) => usesAction(s, 'actions/checkout'));
    if (checkout?.with?.['fetch-depth'] !== 0) {
      problems.push(`${where}: checkout needs fetch-depth: 0 to see main's history`);
    }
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
  // Synchronous only: with `Event` the CLI returns before migrate ran, and FunctionError is empty.
  const types = [...(run?.run ?? '').matchAll(/--invocation-type[=\s]+(\S+)/g)].map((m) => m[1]);
  if (types.length !== 1 || types[0] !== 'RequestResponse') {
    problems.push(`${where}: the migrate invoke must be --invocation-type RequestResponse`);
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
  const groups = Object.keys(DEPLOY_JOBS).map(
    (id) => (workflow.jobs[id]?.concurrency as { group?: unknown } | undefined)?.group,
  );
  if (new Set(groups).size !== groups.length) {
    problems.push(`${DEPLOY_WORKFLOW}: each environment needs its own concurrency group`);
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
    problems.push(
      ...checkPins(file),
      ...checkAnyWorkflow(file, workflow),
      ...checkLandingCapture(file),
    );
    if (file.name === DEPLOY_WORKFLOW) {
      deploy = true;
      problems.push(...checkDeployWorkflow(file, workflow));
    }
  }
  if (!deploy) problems.push(`${DEPLOY_WORKFLOW}: missing`);
  return problems;
}
