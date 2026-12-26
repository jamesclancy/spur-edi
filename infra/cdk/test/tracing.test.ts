import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { OTEL_WRAPPER } from '../src/constructs/spur-function.ts';
import { identityStatements } from './iam.ts';
import { DUMMY_ACCOUNTS, ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Resource = { Properties: Record<string, unknown> };

/**
 * CDK's own deploy-time handlers (the console's asset upload): they run only during a deploy and
 * handle no inbound file, so they carry no ADOT layer (SPEC-Q-811). They still get retention.
 */
const DEPLOY_TIME = /^CustomCDKBucketDeployment/;

/** The functions the app had when tracing came in (WP-605); later ones are checked as well. */
const APP_FUNCTIONS = [
  'poll-channel',
  'job-process',
  'job-flush',
  'job-deliver',
  'housekeeping',
  'indexer',
  'channel-test',
  'job-ingest',
  'api',
  'inbound-http',
  'web-server',
];

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

describe.each(ENVIRONMENT_NAMES)('tracing and log retention (%s)', (env) => {
  const config = loadEnvironmentConfig(env, { account: DUMMY_ACCOUNTS[env] });
  const templates = () => Object.entries(synthEnvironment(env).templates);
  const functions = () =>
    templates().flatMap(([stack, t]) =>
      Object.entries(t.findResources('AWS::Lambda::Function') as Record<string, Resource>).map(
        ([id, fn]) => ({ stack, id, fn, template: t }),
      ),
    );

  it('section 16 AC5 every spur function has active tracing and the ADOT layer from config', () => {
    const traced = functions().filter(({ id }) => !DEPLOY_TIME.test(id));
    // Every function the app names (`spur-<env>-*`); a function added later is covered too.
    const names = traced.map(({ fn }) => fn.Properties.FunctionName);
    expect(names.every((n) => typeof n === 'string' && n.startsWith(`spur-${env}-`))).toBe(true);
    expect(names).toEqual(expect.arrayContaining(APP_FUNCTIONS.map((n) => `spur-${env}-${n}`)));
    for (const { id, fn } of traced) {
      const p = fn.Properties;
      expect({ id, tracing: p.TracingConfig }).toEqual({ id, tracing: { Mode: 'Active' } });
      expect({ id, layers: p.Layers }).toEqual({
        id,
        layers: expect.arrayContaining([config.observability.adotLayerArn]),
      });
      const variables = (p.Environment as { Variables: Record<string, unknown> }).Variables;
      expect(variables.AWS_LAMBDA_EXEC_WRAPPER).toBe(OTEL_WRAPPER);
    }
  });

  it('section 16 AC5 REQ-SEC-011 each traced role may write to X-Ray and nothing more there', () => {
    for (const [stack, template] of templates()) {
      const xray = identityStatements(template).filter(({ statement }) =>
        asArray(statement.Action).some((a) => a.startsWith('xray:')),
      );
      for (const { statement } of xray) {
        expect({ stack, statement }).toEqual({
          stack,
          statement: {
            Effect: 'Allow',
            Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'],
            Resource: '*',
          },
        });
      }
    }
  });

  it('section 16 AC5 every function log group has the configured retention and nothing ships logs', () => {
    for (const { stack, id, fn, template } of functions()) {
      const ref = (fn.Properties.LoggingConfig as { LogGroup?: { Ref: string } } | undefined)
        ?.LogGroup?.Ref;
      expect({ id, ref: typeof ref }).toEqual({ id, ref: 'string' });
      const group = template.findResources('AWS::Logs::LogGroup')[ref as string] as Resource;
      expect({ stack, id, retention: group.Properties.RetentionInDays }).toEqual({
        stack,
        id,
        retention: config.logRetentionDays,
      });
    }
    for (const [, t] of templates()) {
      t.resourceCountIs('AWS::Logs::SubscriptionFilter', 0);
      t.resourceCountIs('AWS::Logs::Destination', 0);
    }
  });
});
