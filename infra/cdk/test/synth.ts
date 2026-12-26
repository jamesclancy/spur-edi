import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Code } from 'aws-cdk-lib/aws-lambda';
import type { CloudAssembly } from 'aws-cdk-lib/cx-api';
import { buildSpurApp, SPUR_APP_CONTEXT, type SpurStacks } from '../src/app.ts';
import {
  ENVIRONMENT_NAMES,
  type EnvironmentName,
  loadEnvironmentConfig,
} from '../src/config/index.ts';
import type { FunctionCodeFactory } from '../src/functions/bundle.ts';

export { ENVIRONMENT_NAMES };

/** Fixed dummy account ids: synth never needs a real account or credentials (Q-690). */
export const DUMMY_ACCOUNTS: Record<EnvironmentName, string> = {
  test: '111111111111',
  staging: '222222222222',
  prod: '333333333333',
};

let stubDir: string | undefined;

/**
 * A stub asset in the bundle's layout (`dist/index.js`), so synth tests skip esbuild. Never
 * deployed: `bin/spur.ts` always bundles. One test bundles a real entry (bundle.test.ts).
 */
export const stubFunctionCode: FunctionCodeFactory = () => {
  if (stubDir === undefined) {
    stubDir = mkdtempSync(join(tmpdir(), 'b602-stub-'));
    mkdirSync(join(stubDir, 'dist'));
    writeFileSync(join(stubDir, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(stubDir, 'dist', 'index.js'), 'export const handler = async () => {};\n');
  }
  return Code.fromAsset(stubDir);
};

export interface SynthResult {
  readonly app: App;
  readonly stacks: SpurStacks;
  readonly assembly: CloudAssembly;
  readonly templates: {
    readonly keys: Template;
    readonly network: Template;
    readonly storage: Template;
    readonly data: Template;
    readonly tracking: Template;
    readonly search: Template;
    readonly migrate: Template;
    readonly workers: Template;
    readonly api: Template;
    readonly inbound: Template;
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
    outdir: mkdtempSync(join(tmpdir(), `b601-synth-${name}-`)),
    context: { ...SPUR_APP_CONTEXT },
  });
  const config = loadEnvironmentConfig(name, { account: DUMMY_ACCOUNTS[name] });
  const stacks = buildSpurApp(app, config, { functionCode: stubFunctionCode });
  const assembly = app.synth();
  const result: SynthResult = {
    app,
    stacks,
    assembly,
    templates: {
      keys: Template.fromStack(stacks.keys),
      network: Template.fromStack(stacks.network),
      storage: Template.fromStack(stacks.storage),
      data: Template.fromStack(stacks.data),
      tracking: Template.fromStack(stacks.tracking),
      search: Template.fromStack(stacks.search),
      migrate: Template.fromStack(stacks.migrate),
      workers: Template.fromStack(stacks.workers),
      api: Template.fromStack(stacks.api),
      inbound: Template.fromStack(stacks.inbound),
    },
  };
  cache.set(name, result);
  return result;
}
