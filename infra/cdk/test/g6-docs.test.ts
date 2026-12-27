import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/functions/bundle.ts';

const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
const REVIEW = 'docs/security/v1-review.md';
const CHECKLIST = 'docs/runbooks/g6-verification.md';
const REQ_SEC_IDS = Array.from(
  { length: 13 },
  (_, i) => `REQ-SEC-${String(i + 1).padStart(3, '0')}`,
);

/** An evidence item: `` `path` › "text" ``, the file at path (from the repo root) holding the text. */
const EVIDENCE = /`([^`]+)` › "([^"]+)"/g;

/**
 * What is wrong with the security review (section 17 G6): a REQ-SEC id without a row, a row
 * without evidence, a cited file that does not exist, or a cited test name the file does not hold.
 */
function securityReviewProblems(
  text: string,
  readRepoFile: (path: string) => string | undefined,
): string[] {
  const problems: string[] = [];
  const rows = new Map<string, string>();
  for (const line of text.split('\n')) {
    const id = /^\| (REQ-SEC-\d{3}) \|/.exec(line)?.[1];
    if (id !== undefined) rows.set(id, line);
  }
  for (const id of REQ_SEC_IDS) {
    const row = rows.get(id);
    if (row === undefined) {
      problems.push(`${id}: no row`);
      continue;
    }
    const items = [...row.matchAll(EVIDENCE)];
    if (items.length === 0) problems.push(`${id}: no evidence item`);
    for (const [, path = '', name = ''] of items) {
      const content = readRepoFile(path);
      if (content === undefined) problems.push(`${id}: ${path} does not exist`);
      else if (!content.includes(name)) problems.push(`${id}: "${name}" is not in ${path}`);
    }
  }
  return problems;
}

const readIfExists = (path: string) => (existsSync(join(REPO_ROOT, path)) ? read(path) : undefined);

/** The checklist's steps: `### G6-nn title` up to the next step or `##` heading. */
function checklistSteps(text: string): { id: string; title: string; body: string }[] {
  return [...text.matchAll(/^### (G6-\d{2}) (.+)\n([\s\S]*?)(?=^### |^## |(?![\s\S]))/gm)].map(
    ([, id = '', title = '', body = '']) => ({ id, title, body }),
  );
}

/** The fields every step carries (WP-608c deliverable 6): command, who, expected, evidence. */
const STEP_FIELDS = ['Command', 'Who', 'Expected', 'Evidence'] as const;

/** Steps missing one of the fields, as `<id>: <field>`. */
function stepFieldProblems(steps: ReturnType<typeof checklistSteps>): string[] {
  return steps.flatMap((s) =>
    STEP_FIELDS.filter((f) => !s.body.includes(`- **${f}**:`)).map((f) => `${s.id}: ${f}`),
  );
}

/**
 * The real-account steps Q-690 and the WP-601 to WP-609 criteria point to the checklist, and
 * the items the spec owner added on 2026-12-26 (WP-608c deliverables 7 to 10): each must be named
 * by at least one step.
 */
const REQUIRED_REFERENCES = [
  'WP-601', // deploy to the test account
  'WP-606', // tag to staging to prod with approval
  'WP-603b', // sign-in and sign-out on the deployed pool
  'WP-604', // test:aws contract suites
  'WP-605', // alarms, Q-810 to Q-812
  'WP-607', // bundle round trip between accounts
  'WP-608', // load runs
  'WP-608b', // chaos levers
  'WP-608d', // holdout set D
  'WP-608e', // the Q-862 engine fix
  'WP-609', // analytics
  'WP-610', // the script benchmark on Lambda (Q-690 decision)
  'NFR-10', // cost report and budget
  'NFR-12', // restore drill
  'Q-810',
  'Q-811',
  'Q-812',
  'Q-860',
  'Q-861',
  'Q-867',
  'tag activation',
];

describe('WP-608c the security review', () => {
  it('section 17 G6 WP-608c AC5 every REQ-SEC id from 001 to 013 has a row, evidence, and cited tests that exist', () => {
    expect(securityReviewProblems(read(REVIEW), readIfExists)).toEqual([]);
  });

  it('section 17 G6 WP-608c AC5 the review has open risks and a sign-off block for the human reviewer', () => {
    const text = read(REVIEW);
    expect(text).toMatch(/^## Open risks$/m);
    expect(text).toMatch(/^## Sign-off$/m);
    for (const field of ['Reviewer:', 'Date:', 'Decision:']) expect(text).toContain(field);
  });

  it('section 17 G6 WP-608c AC5 the check fails when an id is missing, a row has no evidence, or a cited test is not found', () => {
    const files: Record<string, string> = { 'a.test.ts': "it('REQ-SEC-001 holds', ...)" };
    const lookup = (path: string) => files[path];
    const row = (id: string, evidence: string) => `| ${id} | x | ${evidence} | none |`;
    const good = REQ_SEC_IDS.map((id) => row(id, '`a.test.ts` › "REQ-SEC-001 holds"'));
    expect(securityReviewProblems(good.join('\n'), lookup)).toEqual([]);
    expect(securityReviewProblems(good.slice(1).join('\n'), lookup)).toEqual([
      'REQ-SEC-001: no row',
    ]);
    const bad = [
      row('REQ-SEC-001', 'see the tests'),
      row('REQ-SEC-002', '`a.test.ts` › "REQ-SEC-002 renamed"'),
      row('REQ-SEC-003', '`gone.test.ts` › "REQ-SEC-003 x"'),
      ...good.slice(3),
    ];
    expect(securityReviewProblems(bad.join('\n'), lookup)).toEqual([
      'REQ-SEC-001: no evidence item',
      'REQ-SEC-002: "REQ-SEC-002 renamed" is not in a.test.ts',
      'REQ-SEC-003: gone.test.ts does not exist',
    ]);
  });
});

describe('WP-608c the G6 checklist', () => {
  const steps = () => checklistSteps(read(CHECKLIST));
  const stepNaming = (pattern: RegExp) =>
    steps().filter((s) => pattern.test(`${s.title}\n${s.body}`));

  it('Q-690 WP-608c AC6 every step has a command, an owner, an expected result and where the evidence goes', () => {
    expect(steps().length).toBeGreaterThanOrEqual(15);
    expect(stepFieldProblems(steps())).toEqual([]);
    expect(new Set(steps().map((s) => s.id)).size).toBe(steps().length);
  });

  it('Q-690 WP-608c AC6 AC12 each real-account step named in Q-690 and the P6 criteria has a step', () => {
    const missing = REQUIRED_REFERENCES.filter(
      (ref) =>
        stepNaming(new RegExp(`${ref.replace(/[-]/g, '\\-')}(?![a-z0-9])`, 'i')).length === 0,
    );
    expect(missing).toEqual([]);
  });

  it('Q-690 WP-608c AC6 the step check fails on a step without a field', () => {
    const text =
      '## Steps\n\n### G6-01 A\n\n- **Command**: x\n- **Who**: y\n- **Expected**: z\n- **Evidence**: e\n\n' +
      '### G6-02 B\n\n- **Command**: x\n- **Expected**: z\n\n## After\n';
    const parsed = checklistSteps(text);
    expect(parsed.map((s) => s.id)).toEqual(['G6-01', 'G6-02']);
    expect(stepFieldProblems(parsed)).toEqual(['G6-02: Who', 'G6-02: Evidence']);
  });

  it('Q-690 Q-251 WP-608c AC8 the WP-610 step: opt-in, human-run script-bench on a 1,024 MB arm64 Lambda, report, ADR-004 and the fallback', () => {
    const [step, ...more] = stepNaming(/WP-610/);
    expect(more).toEqual([]);
    const body = step?.body ?? '';
    expect(body).toMatch(/opt-in/i);
    expect(body).toMatch(/human/i);
    expect(body).toContain('tools/script-bench/src/handler.ts');
    expect(body).toContain('--architectures arm64');
    expect(body).toContain('--memory-size 1024');
    expect(body).toContain('docs/benchmarks/scripts-lambda.md');
    expect(body).toContain('ADR-004');
    expect(body).toContain('D-05');
    expect(body).toMatch(/isolated-vm/);
    expect(body).toMatch(/not a CI job/i);
  });

  it('Q-860 WP-608c AC10 the load and chaos step states an absolute write-unit ceiling for per-run routes', () => {
    const steps = stepNaming(/Q-860/);
    expect(steps.length).toBeGreaterThanOrEqual(1);
    const body = steps.map((s) => s.body).join('\n');
    expect(body).toMatch(/`per-run`/);
    expect(body).toMatch(/ceiling/i);
    expect(body).toMatch(/WriteUnitsPerDocument|ConsumedWriteCapacityUnits/);
    expect(read(CHECKLIST)).toMatch(/^## Write-unit ceiling for `per-run` routes \(Q-860\)$/m);
  });

  it('Q-860 WP-608c AC10 the ceiling has a per-file term, measured figures, and G6-12 counts base-table writes net of an idle baseline', () => {
    const text = read(CHECKLIST);
    expect(text).toContain('**42 units + 11 units per document + 2 units per control number');
    expect(text).toContain('42 + 11 + 4 = 57 units');
    expect(text).not.toContain('28 + 4 + 6 = 38');
    expect(text).toMatch(/Measured\*\* on the engine's in-memory setup/);
    const [g612] = stepNaming(/^G6-12|Write units within/);
    const body = g612?.body ?? '';
    expect(body).toContain('`TableName=spur-staging-tracking`');
    expect(body).toMatch(/Leave out the series that also carry\s+`GlobalSecondaryIndexName`/);
    expect(body).toMatch(/idle window/);
    expect(body).toMatch(/dedicated tenant/);
  });

  it("WP-608c AC12 G6-09 revokes the holdout tenants' keys and disables the runner user after set D", () => {
    const [holdout] = stepNaming(/spur-holdout run/);
    const body = holdout?.body ?? '';
    expect(body).toContain('/admin/api-keys');
    expect(body).toContain('aws cognito-idp admin-user-global-sign-out');
    expect(body).toContain('aws cognito-idp admin-disable-user');
    expect(body).toMatch(/Removing or archiving a tenant is not supported/);
  });

  it('Q-861 WP-608c AC11 the full-scale load and chaos runs are staging steps with a few hundred files per run', () => {
    const body = stepNaming(/Q-861/)
      .map((s) => s.body)
      .join('\n');
    expect(body).toMatch(/few hundred files/);
    expect(body).toMatch(/staging/);
  });

  it('WP-608c AC12 the chaos staging levers moved from the benchmarks README into the checklist', () => {
    const text = read(CHECKLIST);
    for (const lever of ['throttle', 'duplicate-file', 'slow-partner', 'redrive']) {
      expect(text).toContain(`pnpm load chaos ${lever} --env staging`);
    }
    const readme = read('docs/benchmarks/README.md');
    expect(readme).not.toContain('pnpm load chaos throttle');
    expect(readme).toContain('(../runbooks/g6-verification.md');
  });

  it('WP-608c AC12 WP-608g set D runs with --target aws --target-config, may hold action steps, after the manifest check; WP-608e is merged first', () => {
    const [holdout] = stepNaming(/spur-holdout run/);
    expect(holdout?.body).toContain('--target aws --target-config');
    expect(holdout?.body).toContain('--set D');
    // WP-608g, CR-065 recorded decision: Q-867 point 2 no longer holds.
    expect(holdout?.body).toMatch(/set D may hold `action` steps/);
    expect(holdout?.body).toContain('holdout-runner.json');
    expect(
      stepNaming(/WP-608e/)
        .map((s) => s.body)
        .join('\n'),
    ).toMatch(/merged before/i);
  });

  it('WP-608c AC12 the WP-603b, WP-608 and WP-609 G6 checks are in the checklist', () => {
    const text = read(CHECKLIST);
    expect(text).toMatch(/sign-out/i);
    expect(text).toContain('client_secret_post');
    expect(text).toMatch(/body limit/i);
    expect(text).toContain('4,194,304');
    expect(text).toContain('daily-documents-by-partner');
    expect(text).toMatch(/Iceberg/);
  });

  it('WP-608c the runbook index links the checklist', () => {
    expect(read('docs/runbooks/README.md')).toContain('(g6-verification.md)');
  });
});

describe('Q-690 WP-608c AC7 no CI workflow runs a real-account step', () => {
  /**
   * Commands of the checklist that need credentials; none may appear in a workflow. The gated
   * deploy workflow of WP-606 (off until `SPUR_DEPLOY_ENABLED`) is the only one that deploys.
   */
  const FORBIDDEN = [
    'spur-cost',
    '@spur/cost-report',
    'test:aws',
    '--target aws',
    'pnpm load chaos',
    'spur-test-script-bench',
    'scripts-lambda',
  ];

  it('Q-690 WP-608c AC7 no workflow names spur-cost or a checklist command that needs credentials', () => {
    const dir = join(REPO_ROOT, '.github/workflows');
    const found = readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .flatMap((f) => {
        const text = readFileSync(join(dir, f), 'utf8');
        return FORBIDDEN.filter((cmd) => text.includes(cmd)).map((cmd) => `${f}: ${cmd}`);
      });
    expect(found).toEqual([]);
  });
});
