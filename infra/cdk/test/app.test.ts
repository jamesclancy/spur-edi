import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CfnResource, type Stack, TagManager } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

const packageDir = fileURLToPath(new URL('..', import.meta.url));

/** Environment for a child process with every AWS credential and profile variable removed. */
function offlineEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('AWS_') && !key.startsWith('CDK_')) env[key] = value;
  }
  return { ...env, AWS_EC2_METADATA_DISABLED: 'true' };
}

function cfnResources(root: IConstruct): CfnResource[] {
  return root.node.findAll().filter((c): c is CfnResource => CfnResource.isCfnResource(c));
}

type TagList = { Key: string; Value: string }[] | Record<string, string>;

function tagsOf(props: Record<string, unknown> | undefined): Record<string, string> {
  // A Cognito user pool names its tag map UserPoolTags.
  const tags = (props?.Tags ?? props?.tags ?? props?.UserPoolTags) as TagList | undefined;
  if (tags === undefined) return {};
  if (Array.isArray(tags)) return Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
  return tags;
}

describe.each(ENVIRONMENT_NAMES)('CDK app (%s)', (name) => {
  it('ADR-008 Q-690 AC1 synthesizes offline with no context lookups', () => {
    const { assembly } = synthEnvironment(name);
    expect(assembly.manifest.missing ?? []).toEqual([]);
    expect(assembly.stacks.map((s) => s.stackName).sort()).toEqual(
      [
        'keys',
        'auth',
        'network',
        'storage',
        'data',
        'tracking',
        'search',
        'analytics',
        'migrate',
        'workers',
        'api',
        'inbound',
        'edge',
        'web',
        'observability',
      ]
        .map((stack) => `spur-${name}-${stack}`)
        .sort(),
    );
    for (const stack of assembly.stacks) {
      expect(stack.environment.account).not.toMatch(/unknown/);
      expect(stack.environment.region).not.toMatch(/unknown/);
    }
  });

  it('NFR-10 AC8 every resource that takes tags carries spur:env and spur:component', () => {
    const { stacks, templates } = synthEnvironment(name);
    let checked = 0;
    const components = [
      'keys',
      'auth',
      'network',
      'storage',
      'data',
      'tracking',
      'search',
      'analytics',
      'migrate',
      'workers',
      'api',
      'inbound',
      'observability',
    ] as const;
    for (const component of components) {
      const stack: Stack = stacks[component];
      const template = templates[component].toJSON() as {
        Resources: Record<string, { Properties?: Record<string, unknown> }>;
      };
      for (const resource of cfnResources(stack)) {
        if (!TagManager.isTaggable(resource)) continue;
        // resolve(), not getLogicalId(): a generated secret's logical id is overridden.
        const id = stack.resolve(resource.logicalId) as string;
        const tags = tagsOf(template.Resources[id]?.Properties);
        expect({ id, env: tags['spur:env'], component: tags['spur:component'] }).toEqual({
          id,
          env: name,
          component,
        });
        checked += 1;
      }
      expect(stack.tags.tagValues()).toMatchObject({
        'spur:env': name,
        'spur:component': component,
      });
    }
    expect(checked).toBeGreaterThan(10);
  });

  it('Q-701 AC11 WP-709b no EC2 instance or container task is defined in any subnet, but the Fargate large task', () => {
    const { templates } = synthEnvironment(name);
    const forbidden = [
      'AWS::EC2::Instance',
      'AWS::EC2::LaunchTemplate',
      'AWS::AutoScaling::AutoScalingGroup',
      'AWS::ECS::Service',
      'AWS::ECS::CapacityProvider',
      'AWS::Batch::ComputeEnvironment',
    ];
    for (const template of Object.values(templates)) {
      for (const type of forbidden) template.resourceCountIs(type, 0);
    }
    // CR-044 puts one task in the channel subnets. It is Fargate only, which has no instance
    // metadata service, so Q-701 point 3 still holds (SPEC-Q-917).
    const tasks = Object.entries(templates).flatMap(([stack, t]) =>
      Object.values(
        t.findResources('AWS::ECS::TaskDefinition') as Record<
          string,
          { Properties: { Family: string; RequiresCompatibilities: string[] } }
        >,
      ).map((task) => ({ stack, ...task.Properties })),
    );
    expect(
      tasks.map(({ stack, Family, RequiresCompatibilities }) => ({
        stack,
        Family,
        RequiresCompatibilities,
      })),
    ).toEqual([
      { stack: 'workers', Family: `spur-${name}-large`, RequiresCompatibilities: ['FARGATE'] },
    ]);
  });

  it('NFR-12 stacks are termination-protected where the config asks for deletion protection', () => {
    const { stacks } = synthEnvironment(name);
    for (const stack of Object.values(stacks)) {
      expect((stack as Stack).terminationProtection).toBe(name !== 'test');
    }
  });
});

describe('ADR-008 Q-690 AC1 the app entry point', () => {
  it.each(ENVIRONMENT_NAMES)(
    'ADR-008 Q-690 AC1 bin/spur.ts synthesizes %s without credentials',
    (name) => {
      const outdir = mkdtempSync(join(tmpdir(), `b601-bin-${name}-`));
      // The assembly holds every function bundle; remove it so test runs fill no temp space.
      onTestFinished(() => rmSync(outdir, { recursive: true, force: true }));
      // A stand-in for the console's OpenNext output (WP-603), so no web build is needed.
      const openNext = mkdtempSync(join(tmpdir(), 'b603-open-next-'));
      onTestFinished(() => rmSync(openNext, { recursive: true, force: true }));
      mkdirSync(join(openNext, 'server-functions', 'default'), { recursive: true });
      mkdirSync(join(openNext, 'assets'));
      writeFileSync(join(openNext, 'server-functions', 'default', 'index.mjs'), '');
      writeFileSync(join(openNext, 'assets', 'BUILD_ID'), 'stub\n');
      execFileSync(process.execPath, ['bin/spur.ts'], {
        cwd: packageDir,
        env: {
          ...offlineEnv(),
          CDK_OUTDIR: outdir,
          CDK_CONTEXT_JSON: JSON.stringify({ env: name }),
          SPUR_OPEN_NEXT_DIR: openNext,
        },
        stdio: 'pipe',
      });
      const manifest = JSON.parse(readFileSync(join(outdir, 'manifest.json'), 'utf8')) as {
        missing?: unknown[];
      };
      expect(manifest.missing ?? []).toEqual([]);
      for (const stack of [
        'auth',
        'network',
        'data',
        'tracking',
        'search',
        'analytics',
        'workers',
        'api',
        'edge',
        'web',
        'inbound',
        'observability',
      ]) {
        expect(existsSync(join(outdir, `spur-${name}-${stack}.template.json`))).toBe(true);
      }
    },
    // Nine esbuild bundles per synth, the API's among them; shared CI runners are slow.
    180_000,
  );

  it('REQ-CON-003 AC9 bin/spur.ts refuses a missing or unknown environment', () => {
    for (const context of [{}, { env: 'dev' }]) {
      let stderr = '';
      try {
        execFileSync(process.execPath, ['bin/spur.ts'], {
          cwd: packageDir,
          env: {
            ...offlineEnv(),
            CDK_OUTDIR: mkdtempSync(join(tmpdir(), 'b601-bin-bad-')),
            CDK_CONTEXT_JSON: JSON.stringify(context),
          },
          stdio: 'pipe',
        });
      } catch (error) {
        stderr = String((error as { stderr: Buffer }).stderr);
      }
      expect(stderr).toMatch(/test, staging, prod/);
    }
  }, 60_000);
});

describe('Q-690 AC12 README', () => {
  it('Q-690 AC12 gives the synth, bootstrap and deploy commands for the test account', () => {
    const readme = readFileSync(join(packageDir, 'README.md'), 'utf8');
    expect(readme).toContain('pnpm --filter @spur/infra-cdk synth -c env=test');
    expect(readme).toMatch(/cdk bootstrap aws:\/\/<test-account-id>\/<region>/);
    expect(readme).toMatch(/cdk deploy --all -c env=test/);
    expect(readme).toMatch(/G6/);
  });
});
