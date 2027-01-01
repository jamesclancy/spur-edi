import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { checkWorkflows, type WorkflowFile } from '../src/workflow-check.ts';
import { readRepoFile, repoRoot } from './helpers.ts';

// WP-606 deliverable 7: the deploy workflow's guards, and the rules every workflow follows.

/** A GitHub Actions expression, `${{ … }}`, built so no string literal holds the template. */
const expr = (inner: string): string => `$${'{{'} ${inner} }}`;

const workflows = (): WorkflowFile[] =>
  readdirSync(join(repoRoot, '.github/workflows'))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => ({ name, text: readRepoFile('.github/workflows', name) }));

type Step = Record<string, unknown> & {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
};
type Job = Record<string, unknown> & { steps?: Step[] };
type Workflow = Record<string, unknown> & {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
};

/** The repository's workflows with one changed through its parsed form (comments are lost). */
function withChanged(name: string, change: (workflow: Workflow) => void): WorkflowFile[] {
  return workflows().map((file) => {
    if (file.name !== name) return file;
    const workflow = parse(file.text) as Workflow;
    change(workflow);
    return { name, text: stringify(workflow) };
  });
}

/** The repository's workflows with a text replacement in one file. */
function withText(name: string, from: string | RegExp, to: string): WorkflowFile[] {
  return workflows().map((file) => {
    if (file.name !== name) return file;
    const text = file.text.replace(from, to);
    expect(text, `${String(from)} not found in ${name}`).not.toBe(file.text);
    return { name, text };
  });
}

const job = (w: Workflow, id: string): Job => {
  const found = w.jobs[id];
  if (found === undefined) throw new Error(`no job ${id}`);
  return found;
};
const stepIndex = (j: Job, test: (s: Step) => boolean) => (j.steps ?? []).findIndex(test);
const isInvoke = (s: Step) => (s.run ?? '').includes('aws lambda invoke');
const isSwitch = (s: Step) => /cdk deploy\b.*--all/.test(s.run ?? '');

/** Only the problems a change adds, so a comment lost by stringify does not count. */
function added(files: WorkflowFile[]): string[] {
  const before = new Set(checkWorkflows(workflows()));
  return checkWorkflows(files).filter((p) => !before.has(p));
}

describe('workflow check (WP-606 deliverable 7)', () => {
  it('section 16 Q-690 AC6 AC7 AC8 the repository workflows pass', () => {
    expect(workflows().map((f) => f.name)).toContain('deploy.yml');
    expect(checkWorkflows(workflows())).toEqual([]);
  });

  it.each(['test', 'staging', 'prod'])(
    'Q-690 AC6 the %s job does nothing unless SPUR_DEPLOY_ENABLED is true',
    (id) => {
      const problems = added(
        withChanged('deploy.yml', (w) => {
          const j = job(w, id);
          j.if = String(j.if).replace("vars.SPUR_DEPLOY_ENABLED == 'true' && ", '');
        }),
      );
      expect(problems).toContainEqual(
        expect.stringMatching(new RegExp(`job ${id}.*SPUR_DEPLOY_ENABLED`)),
      );
    },
  );

  it('Q-690 AC6 without the disabled job no notice says why nothing deployed', () => {
    const problems = added(withChanged('deploy.yml', (w) => delete w.jobs.disabled));
    expect(problems).toContainEqual(expect.stringMatching(/notice/));
  });

  it('section 16 AC6 main deploys to test and a v* tag to staging and prod; any other trigger fails', () => {
    const triggers = [
      (w: Workflow) => {
        w.on.pull_request = {};
      },
      (w: Workflow) => {
        w.on.workflow_dispatch = {};
      },
      (w: Workflow) => {
        (w.on.push as Record<string, unknown>).branches = ['main', 'release'];
      },
      (w: Workflow) => {
        (w.on.push as Record<string, unknown>).tags = ['*'];
      },
    ];
    for (const change of triggers) {
      expect(added(withChanged('deploy.yml', change))).toContainEqual(
        expect.stringMatching(/deploy\.yml: (triggers|push)/),
      );
    }
    const wrongRef = added(
      withChanged('deploy.yml', (w) => {
        const j = job(w, 'test');
        j.if = String(j.if).replace(
          "github.ref == 'refs/heads/main'",
          "startsWith(github.ref, 'refs/tags/v')",
        );
      }),
    );
    expect(wrongRef).toContainEqual(expect.stringMatching(/job test.*refs\/heads\/main/));
  });

  it('section 16 AC6 prod waits for staging in the prod environment, where required reviewers approve', () => {
    expect(
      added(withChanged('deploy.yml', (w) => (job(w, 'prod').environment = 'staging'))),
    ).toContainEqual(expect.stringMatching(/job prod.*environment prod/));
    expect(added(withChanged('deploy.yml', (w) => delete job(w, 'prod').needs))).toContainEqual(
      expect.stringMatching(/job prod.*needs staging/),
    );
    expect(
      added(withChanged('deploy.yml', (w) => delete job(w, 'staging').environment)),
    ).toContainEqual(expect.stringMatching(/job staging.*environment staging/));
  });

  it('Q-690 AC6 only deploy jobs request id-token: write, never the workflow or another job', () => {
    expect(
      added(
        withChanged('deploy.yml', (w) => {
          w.permissions = { contents: 'read', 'id-token': 'write' };
        }),
      ),
    ).toContainEqual(expect.stringMatching(/deploy\.yml: workflow permissions/));
    expect(
      added(
        withChanged('deploy.yml', (w) => {
          job(w, 'disabled').permissions = { 'id-token': 'write' };
        }),
      ),
    ).toContainEqual(expect.stringMatching(/job disabled.*id-token/));
    expect(
      added(
        withChanged('ci.yml', (w) => {
          job(w, 'verify').permissions = { contents: 'read', 'id-token': 'write' };
        }),
      ),
    ).toContainEqual(expect.stringMatching(/ci\.yml: job verify.*id-token/));
  });

  it('Q-690 AC8 pull request workflows use no AWS role, no AWS keys and no secret but GITHUB_TOKEN', () => {
    const changes: ((w: Workflow) => void)[] = [
      (w) => {
        job(w, 'verify').steps?.push({
          uses: 'aws-actions/configure-aws-credentials@789683517d297d8e6dae7a179e3ab5483a61a739',
          with: { 'role-to-assume': 'arn:aws:iam::111111111111:role/x', 'aws-region': 'us-east-1' },
        });
      },
      (w) => {
        job(w, 'verify').env = { AWS_SECRET_ACCESS_KEY: expr('secrets.AWS_SECRET_ACCESS_KEY') };
      },
      (w) => {
        job(w, 'verify').env = { TOKEN: expr('secrets.NPM_TOKEN') };
      },
    ];
    for (const change of changes) {
      expect(added(withChanged('ci.yml', change))).toContainEqual(
        expect.stringMatching(/^ci\.yml: /),
      );
    }
    // GITHUB_TOKEN is the one secret a pull request workflow may name.
    expect(
      added(
        withChanged('ci.yml', (w) => {
          job(w, 'verify').env = { GH_TOKEN: expr('secrets.GITHUB_TOKEN') };
        }),
        // Stringify drops comments, so the pin comments are missing here; that rule is tested below.
      ).filter((p) => !p.includes('version comment')),
    ).toEqual([]);
  });

  it('section 16 no workflow uses pull_request_target', () => {
    expect(
      added(
        withChanged('ci.yml', (w) => {
          w.on.pull_request_target = {};
        }),
      ),
    ).toContainEqual(expect.stringMatching(/ci\.yml: .*pull_request_target/));
  });

  it('Q-690 AC6 the deploy workflow names no secret, no AWS key and assumes its role only through OIDC', () => {
    expect(
      added(
        withText(
          'deploy.yml',
          `role-to-assume: ${expr('vars.SPUR_AWS_DEPLOY_ROLE_ARN')}`,
          `role-to-assume: ${expr('secrets.ROLE')}`,
        ),
      ),
    ).toContainEqual(expect.stringMatching(/deploy\.yml: .*secret/));
    expect(
      added(
        withChanged('deploy.yml', (w) => {
          const creds = (job(w, 'test').steps ?? []).find((s) =>
            s.uses?.startsWith('aws-actions/'),
          );
          if (creds?.with) creds.with['aws-access-key-id'] = 'AKIA';
        }),
      ),
    ).toContainEqual(expect.stringMatching(/job test.*OIDC/));
    expect(
      added(withText('deploy.yml', 'aws lambda invoke', 'set -x; aws lambda invoke')),
    ).toContainEqual(expect.stringMatching(/set -x/));
  });

  it('section 16 REQ-DB-005 AC7 migrate runs, and must succeed, before the new code is switched in', () => {
    // Switching in before migrate.
    expect(
      added(
        withChanged('deploy.yml', (w) => {
          const steps = job(w, 'staging').steps ?? [];
          const [switchStep] = steps.splice(stepIndex(job(w, 'staging'), isSwitch), 1);
          if (switchStep) steps.splice(stepIndex(job(w, 'staging'), isInvoke), 0, switchStep);
        }),
      ),
    ).toContainEqual(expect.stringMatching(/job staging.*migrate.*before/));
    // A failed migrate that does not stop the job.
    expect(
      added(
        withChanged('deploy.yml', (w) => {
          const step = (job(w, 'prod').steps ?? [])[stepIndex(job(w, 'prod'), isInvoke)];
          if (step) step['continue-on-error'] = true;
        }),
      ),
    ).toContainEqual(expect.stringMatching(/job prod.*migrate.*fail/));
    expect(added(withText('deploy.yml', /exit 1\n/, '\n'))).toContainEqual(
      expect.stringMatching(/job test.*migrate.*fail/),
    );
    // No migrate step at all.
    expect(
      added(
        withChanged('deploy.yml', (w) => {
          job(w, 'test').steps?.splice(stepIndex(job(w, 'test'), isInvoke), 1);
        }),
      ),
    ).toContainEqual(expect.stringMatching(/job test.*migrate/));
  });

  it('REQ-SEC-010 AC6 each deploy job builds a CycloneDX SBOM before it holds AWS credentials', () => {
    expect(
      added(
        withText(
          'deploy.yml',
          'format: cyclonedx-json\n          output-file: sbom-prod',
          'format: spdx-json\n          output-file: sbom-prod',
        ),
      ),
    ).toContainEqual(expect.stringMatching(/job prod.*SBOM/));
  });

  it('REQ-SEC-010 CR-045 third-party actions are pinned to a full commit SHA with a version comment Dependabot updates', () => {
    expect(
      added(
        withText(
          'ci.yml',
          'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
          'actions/checkout@v7',
        ),
      ),
    ).toContainEqual(expect.stringMatching(/ci\.yml: actions\/checkout@v7 .*SHA/));
    expect(
      added(
        withText(
          'deploy.yml',
          'anchore/sbom-action@dfcb83b97731532d72be422cbc51ee64adb6fd56 # v0.24.4',
          'anchore/sbom-action@dfcb83b97731532d72be422cbc51ee64adb6fd56',
        ),
      ),
    ).toContainEqual(expect.stringMatching(/deploy\.yml: anchore\/sbom-action@.*version comment/));
  });
  it.each(['github.ref_name', 'github.event.head_commit.message', 'inputs.ref', 'env.SPUR_ENV'])(
    'section 16 an expression of %s inside a run script fails: values go through env',
    (inner) => {
      for (const name of ['deploy.yml', 'ci.yml']) {
        const problems = added(
          withChanged(name, (w) => {
            const [first] = Object.values(w.jobs);
            first?.steps?.push({ name: 'echo', run: `echo "${expr(inner)}"` });
          }),
        );
        expect(problems).toContainEqual(
          expect.stringMatching(new RegExp(`^${name.replace('.', '\\.')}: .*run script.*env`)),
        );
      }
    },
  );

  it.each([
    "format('{0}', github.ref_name)",
    'toJSON(github.event)',
    "join(fromJSON(format('[{0}]', toJSON(inputs.ref))), ',')",
    'GITHUB.ref_name',
    "github['ref_name']",
    'secrets.DEPLOY_TOKEN',
    'vars.SPUR_REGION',
    'steps.plan.outputs.diff',
    'needs.test.outputs.version',
    'matrix.shard',
    "contains(github.event.pull_request.labels.*.name, 'x') && env.SPUR_ENV",
  ])('section 16 a run script expression that references a context anywhere fails: %s', (inner) => {
    const problems = added(
      withChanged('ci.yml', (w) => {
        const [first] = Object.values(w.jobs);
        first?.steps?.push({ name: 'echo', run: `echo "${expr(inner)}"` });
      }),
    );
    expect(problems).toContainEqual(expect.stringMatching(/^ci\.yml: .*run script.*env/));
  });

  it('section 16 an actions/github-script script that references a context fails', () => {
    const problems = added(
      withChanged('ci.yml', (w) => {
        const [first] = Object.values(w.jobs);
        first?.steps?.push({
          name: 'script',
          uses: 'actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea # v7.0.1',
          with: { script: `core.info('${expr('toJSON(github.event.issue.title)')}')` },
        });
      }),
    );
    expect(problems).toContainEqual(expect.stringMatching(/^ci\.yml: .*run script.*env/));
  });

  it('section 16 a run script with no expression, or one naming no context, still passes', () => {
    for (const run of [
      'echo "$GITHUB_REF_NAME" "$SPUR_ENV"',
      `echo "${expr('runner.os')}" "${expr("format('{0}', 'x')")}"`,
    ]) {
      const problems = added(
        withChanged('ci.yml', (w) => {
          const [first] = Object.values(w.jobs);
          first?.steps?.push({ name: 'echo', run });
        }),
      );
      // withChanged re-serializes the file (dropping version comments): look at run scripts only.
      expect(problems.filter((p) => /run script/.test(p))).toEqual([]);
    }
  });

  it.each(['test', 'staging', 'prod'])(
    'section 16 the %s job keeps its own concurrency group and never cancels a running deploy',
    (id) => {
      const removed = added(withChanged('deploy.yml', (w) => delete job(w, id).concurrency));
      expect(removed).toContainEqual(expect.stringMatching(new RegExp(`job ${id}.*concurrency`)));
      const cancelling = added(
        withChanged('deploy.yml', (w) => {
          (job(w, id).concurrency as Record<string, unknown>)['cancel-in-progress'] = true;
        }),
      );
      expect(cancelling).toContainEqual(
        expect.stringMatching(new RegExp(`job ${id}.*concurrency`)),
      );
      const shared = added(
        withChanged('deploy.yml', (w) => {
          for (const other of ['test', 'staging', 'prod']) {
            (job(w, other).concurrency as Record<string, unknown>).group = 'deploy';
          }
        }),
      );
      expect(shared).toContainEqual(expect.stringMatching(/concurrency/));
    },
  );

  it.each(['test', 'staging', 'prod'])(
    'Q-690 AC6 the %s job condition is exactly the flag and its ref: an || or an extra term fails',
    (id) => {
      for (const change of [
        (c: string) => c.replace(' && ', ' || '),
        (c: string) => `${c} || github.event_name == 'push'`,
        (c: string) => `(${c}) || true`,
      ]) {
        const problems = added(
          withChanged('deploy.yml', (w) => {
            const j = job(w, id);
            j.if = change(String(j.if));
          }),
        );
        expect(problems).toContainEqual(
          expect.stringMatching(new RegExp(`job ${id}.*must run only if`)),
        );
      }
      // Whitespace alone is not a change.
      expect(
        added(
          withChanged('deploy.yml', (w) => {
            const j = job(w, id);
            j.if = `  ${String(j.if).replace(' && ', '   &&\n ')} `;
          }),
        ).filter((p) => !p.includes('version comment')),
      ).toEqual([]);
    },
  );

  it('section 16 REQ-DB-005 AC7 the migrate invoke must be synchronous: --invocation-type Event fails', () => {
    for (const type of ['Event', 'DryRun']) {
      expect(
        added(
          withText('deploy.yml', /--invocation-type RequestResponse/, `--invocation-type ${type}`),
        ),
      ).toContainEqual(expect.stringMatching(/job test.*RequestResponse/));
    }
    expect(added(withText('deploy.yml', /--invocation-type RequestResponse /, ''))).toContainEqual(
      expect.stringMatching(/job test.*RequestResponse/),
    );
  });

  it.each(['staging', 'prod'])(
    'section 16 the %s job refuses a tag whose commit is not on main, before it holds credentials',
    (id) => {
      const isGuard = (s: Step) => (s.run ?? '').includes('merge-base --is-ancestor');
      expect(
        added(
          withChanged('deploy.yml', (w) =>
            job(w, id).steps?.splice(stepIndex(job(w, id), isGuard), 1),
          ),
        ),
      ).toContainEqual(expect.stringMatching(new RegExp(`job ${id}.*on main`)));
      // After the credentials step: too late.
      expect(
        added(
          withChanged('deploy.yml', (w) => {
            const steps = job(w, id).steps ?? [];
            const [guard] = steps.splice(stepIndex(job(w, id), isGuard), 1);
            const creds = stepIndex(job(w, id), (s) => (s.uses ?? '').startsWith('aws-actions/'));
            if (guard) steps.splice(creds + 1, 0, guard);
          }),
        ),
      ).toContainEqual(expect.stringMatching(new RegExp(`job ${id}.*on main`)));
      // A shallow checkout cannot see main's history.
      expect(
        added(
          withChanged('deploy.yml', (w) => {
            const checkout = (job(w, id).steps ?? [])[0];
            if (checkout?.with) delete checkout.with['fetch-depth'];
          }),
        ),
      ).toContainEqual(expect.stringMatching(new RegExp(`job ${id}.*fetch-depth`)));
    },
  );

  it.each([
    ['pnpm landing:shots', 'landing:shots'],
    ['pnpm landing:clips', 'landing:clips'],
    ['pnpm --filter @spur/landing-voice run lexicon', 'landing-voice'],
    ['node apps/web/e2e/landing/shots.ts', 'e2e/landing/shots'],
    [
      'pnpm --filter @spur/web exec playwright test e2e/landing/capture.spec.ts',
      'e2e/landing/capture',
    ],
    [
      'pnpm exec playwright test --config playwright.landing.config.ts',
      'playwright.landing.config',
    ],
    ['E2E_STACK_CONFIG=other.config.ts pnpm test:e2e:stack', 'E2E_STACK_CONFIG'],
  ])(
    'WP-1002 WP-1006 AC10 Q-1218 a workflow that runs the landing capture fails: %s',
    (run, found) => {
      const problems = added(withText('ci.yml', 'run: pnpm test:e2e:stack', `run: ${run}`));
      expect(problems).toContainEqual(
        `ci.yml: runs the landing capture (${found}); it runs locally only (Q-1218)`,
      );
    },
  );
});
