import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ContainerImage } from 'aws-cdk-lib/aws-ecs';
import { Code } from 'aws-cdk-lib/aws-lambda';
import { Source } from 'aws-cdk-lib/aws-s3-deployment';
import type { CloudAssembly } from 'aws-cdk-lib/cx-api';
import { buildSpurApp, SPUR_APP_CONTEXT, type SpurStacks } from '../src/app.ts';
import {
  ENVIRONMENT_NAMES,
  type EnvironmentConfig,
  type EnvironmentName,
  loadEnvironmentConfig,
} from '../src/config/index.ts';
import type { NextSiteCode } from '../src/constructs/next-site.ts';
import type { FunctionCodeFactory, FunctionEntry } from '../src/functions/bundle.ts';
import type { TaskImageFactory } from '../src/functions/task-image.ts';
import { AuthStack } from '../src/stacks/auth-stack.ts';
import { KeysStack } from '../src/stacks/keys-stack.ts';
import { ObservabilityStack } from '../src/stacks/observability-stack.ts';

export { ENVIRONMENT_NAMES };

/** Fixed dummy account ids: synth never needs a real account or credentials (Q-690). */
export const DUMMY_ACCOUNTS: Record<EnvironmentName, string> = {
  test: '111111111111',
  staging: '222222222222',
  prod: '333333333333',
};

let stubDir: string | undefined;

/** Temp directories this module made: stub assets and cloud assemblies. */
const madeDirs: string[] = [];
/** A temp directory removed after the test file (stub assets, cloud assemblies). */
export const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
};

/** Removes the stubs and assemblies of this test file (test/setup.ts runs it after each file). */
export function removeSynthDirs(): void {
  for (const dir of madeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  stubDir = undefined;
  webStubDir = undefined;
  taskStubDir = undefined;
  cache.clear();
}

/**
 * A stub asset in the bundle's layout (`dist/index.js`), so synth tests skip esbuild. Never
 * deployed: `bin/spur.ts` always bundles. One test bundles a real entry (bundle.test.ts).
 */
export const stubFunctionCode: FunctionCodeFactory = () => {
  if (stubDir === undefined) {
    stubDir = tempDir('b602-stub-');
    mkdirSync(join(stubDir, 'dist'));
    writeFileSync(join(stubDir, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(stubDir, 'dist', 'index.js'), 'export const handler = async () => {};\n');
  }
  return Code.fromAsset(stubDir);
};

let taskStubDir: string | undefined;

/**
 * A stub build context for the `large` task image (WP-709b): synth only fingerprints it. Never
 * deployed: `bin/spur.ts` uses the bundle with apps/worker/Dockerfile (`bundledTaskImage`).
 */
export const stubTaskImage: TaskImageFactory = () => {
  if (taskStubDir === undefined) {
    taskStubDir = tempDir('b709b-task-stub-');
    writeFileSync(join(taskStubDir, 'Dockerfile'), 'FROM scratch\n');
  }
  return ContainerImage.fromAsset(taskStubDir);
};

let webStubDir: string | undefined;

/**
 * A stub of the OpenNext output (`server-functions/default`, `assets`), so synth tests need no
 * console build. `bin/spur.ts` uses the real one (`openNextCode`).
 */
export const stubWebCode = (): NextSiteCode => {
  if (webStubDir === undefined) {
    webStubDir = tempDir('b603-web-stub-');
    mkdirSync(join(webStubDir, 'server'));
    mkdirSync(join(webStubDir, 'assets', '_next', 'static'), { recursive: true });
    writeFileSync(
      join(webStubDir, 'server', 'index.mjs'),
      'export const handler = async () => {};\n',
    );
    writeFileSync(join(webStubDir, 'assets', 'BUILD_ID'), 'stub\n');
  }
  return {
    server: Code.fromAsset(join(webStubDir, 'server')),
    assets: Source.asset(join(webStubDir, 'assets')),
  };
};

/**
 * The keys and auth stacks alone, for a config variant (federation, self sign-up, a custom
 * domain): faster than a whole app, and cleaned up with the other assemblies.
 */
export function synthAuthStackWithStack(config: EnvironmentConfig): {
  template: Template;
  stack: AuthStack;
} {
  const app = new App({ outdir: tempDir('b603b-auth-'), context: { ...SPUR_APP_CONTEXT } });
  const env = { account: config.account, region: config.region };
  const keys = new KeysStack(app, 'keys', { env, config });
  const stack = new AuthStack(app, 'auth', {
    env,
    config,
    key: keys.key,
    functionCode: stubFunctionCode,
  });
  return { template: Template.fromStack(stack), stack };
}

/** The keys and observability stacks alone, for a config variant (a budget threshold, WP-608c). */
export function synthObservabilityStacks(config: EnvironmentConfig): {
  keys: Template;
  observability: Template;
} {
  const app = new App({ outdir: tempDir('b608c-obs-'), context: { ...SPUR_APP_CONTEXT } });
  const env = { account: config.account, region: config.region };
  const keys = new KeysStack(app, 'keys', { env, config });
  const observability = new ObservabilityStack(app, 'observability', {
    env,
    config,
    key: keys.key,
    functionNames: [`spur-${config.envName}-api`],
    searchDomainName: `spur-${config.envName}-search`,
  });
  return { keys: Template.fromStack(keys), observability: Template.fromStack(observability) };
}

export function synthAuthStack(config: EnvironmentConfig): Template {
  return synthAuthStackWithStack(config).template;
}

export interface SynthResult {
  readonly app: App;
  /** Every entry the stacks asked the code factory for, in order (WP-608c AC9). */
  readonly entries: readonly FunctionEntry[];
  /** Every entry the stacks asked the task image factory for (WP-608k deliverable 4). */
  readonly taskEntries: readonly FunctionEntry[];
  readonly stacks: SpurStacks;
  readonly assembly: CloudAssembly;
  readonly templates: {
    readonly keys: Template;
    readonly auth: Template;
    readonly network: Template;
    readonly storage: Template;
    readonly data: Template;
    readonly tracking: Template;
    readonly search: Template;
    readonly analytics: Template;
    readonly migrate: Template;
    readonly workers: Template;
    readonly api: Template;
    readonly inbound: Template;
    readonly edge: Template;
    readonly web: Template;
    readonly observability: Template;
  };
}

const cache = new Map<EnvironmentName, SynthResult>();

/**
 * Synthesizes one environment offline: dummy account, no credentials, no context lookups.
 * The result is cached per environment, because a synth takes a few seconds.
 */
export function synthEnvironment(name: EnvironmentName): SynthResult {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;
  const app = new App({
    outdir: tempDir(`b601-synth-${name}-`),
    context: { ...SPUR_APP_CONTEXT },
  });
  const config = loadEnvironmentConfig(name, { account: DUMMY_ACCOUNTS[name] });
  const entries: FunctionEntry[] = [];
  const taskEntries: FunctionEntry[] = [];
  const stacks = buildSpurApp(app, config, {
    functionCode: (entry) => {
      entries.push(entry);
      return stubFunctionCode(entry);
    },
    webCode: stubWebCode,
    taskImage: (entry) => {
      taskEntries.push(entry);
      return stubTaskImage(entry);
    },
  });
  const assembly = app.synth();
  const result: SynthResult = {
    app,
    entries,
    taskEntries,
    stacks,
    assembly,
    templates: {
      keys: Template.fromStack(stacks.keys),
      auth: Template.fromStack(stacks.auth),
      network: Template.fromStack(stacks.network),
      storage: Template.fromStack(stacks.storage),
      data: Template.fromStack(stacks.data),
      tracking: Template.fromStack(stacks.tracking),
      search: Template.fromStack(stacks.search),
      analytics: Template.fromStack(stacks.analytics),
      migrate: Template.fromStack(stacks.migrate),
      workers: Template.fromStack(stacks.workers),
      api: Template.fromStack(stacks.api),
      inbound: Template.fromStack(stacks.inbound),
      edge: Template.fromStack(stacks.edge),
      web: Template.fromStack(stacks.web),
      observability: Template.fromStack(stacks.observability),
    },
  };
  cache.set(name, result);
  return result;
}
