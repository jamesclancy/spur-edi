#!/usr/bin/env node
// CDK app entry (ADR-008): `pnpm --filter @spur/infra-cdk synth -c env=test`.
// Synth is offline: explicit account, region and AZs, no context lookups (Q-690).
import { App } from 'aws-cdk-lib';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import { EnvironmentConfigError, loadEnvironmentConfig } from '../src/config/index.ts';
import { bundledFunctionCode, removeBundles } from '../src/functions/bundle.ts';

const app = new App({ context: { ...SPUR_APP_CONTEXT } });
const context = (key: string): string | undefined => {
  const value: unknown = app.node.tryGetContext(key);
  return typeof value === 'string' && value !== '' ? value : undefined;
};
const list = (value: string | undefined) => value?.split(',').map((item) => item.trim());
// The deploy workflow passes unset repository variables as empty strings: those mean "not set".
const variable = (name: string): string | undefined => process.env[name] || undefined;

try {
  const config = loadEnvironmentConfig(context('env') ?? '(none)', {
    account: context('account') ?? variable('SPUR_AWS_ACCOUNT_ID'),
    region: context('region') ?? variable('SPUR_AWS_REGION'),
    availabilityZones: list(context('azs') ?? variable('SPUR_AWS_AZS')),
    payloadBucketName: context('payloadBucketName'),
    consoleOrigins: list(context('consoleOrigin')),
  });
  buildSpurApp(app, config, { functionCode: bundledFunctionCode });
  app.synth();
} catch (error) {
  if (!(error instanceof EnvironmentConfigError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  // The assets are now in the cloud assembly; the bundle directories are not needed.
  removeBundles();
}
