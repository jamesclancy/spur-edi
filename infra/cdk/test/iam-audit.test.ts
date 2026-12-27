import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AnyPrincipal, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import {
  auditTemplates,
  sharedRoleViolations,
  WILDCARD_PRINCIPAL_ALLOW_LIST,
  wildcardPrincipalViolations,
  wildcardResourceViolations,
} from './iam.ts';
import { ENVIRONMENT_NAMES, synthEnvironment, tempDir } from './synth.ts';

describe.each(ENVIRONMENT_NAMES)('REQ-SEC-011 IAM audit (%s)', (env) => {
  const stacks = () => synthEnvironment(env).assembly.stacks;

  it('REQ-SEC-011 WP-608c AC4 the audit walks every stack of the environment', () => {
    const names = stacks().map((s) => s.stackName);
    expect(names.length).toBeGreaterThanOrEqual(15);
    expect(names.every((n) => n.startsWith(`spur-${env}-`))).toBe(true);
    const report = auditTemplates(
      stacks().map((s) => ({ stack: s.stackName, template: Template.fromJSON(s.template) })),
    );
    expect(report.stacks.sort()).toEqual([...names].sort());
    expect(report.functions).toBeGreaterThan(10);
  });

  it('REQ-SEC-011 WP-608c AC4 no Resource "*" outside the allow-list, no wildcard principal, no shared role', () => {
    const report = auditTemplates(
      stacks().map((s) => ({ stack: s.stackName, template: Template.fromJSON(s.template) })),
    );
    expect(report.violations).toEqual([]);
  });
});

/** A stack with one planted fault, synthesized offline (the assembly is in memory). */
function planted(build: (stack: Stack) => void): Template {
  const app = new App({ outdir: tempDir('b608c-planted-') });
  const stack = new Stack(app, 'planted', {
    env: { account: '111111111111', region: 'us-east-1' },
  });
  build(stack);
  return Template.fromStack(stack);
}
const inlineCode = Code.fromInline('export const handler = async () => {};');
const fn = (stack: Stack, id: string, role?: Role) =>
  new LambdaFunction(stack, id, {
    runtime: Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: inlineCode,
    ...(role === undefined ? {} : { role }),
  });

describe('REQ-SEC-011 the audit itself', () => {
  it('REQ-SEC-011 WP-608c AC4 fails on a planted wildcard resource', () => {
    const template = planted((stack) => {
      fn(stack, 'Fn').addToRolePolicy(
        new PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] }),
      );
    });
    expect(wildcardResourceViolations(template)).toEqual([
      expect.stringMatching(/: s3:GetObject$/),
    ]);
    expect(auditTemplates([{ stack: 'planted', template }]).violations).toEqual([
      expect.stringMatching(/^planted: wildcard resource .*s3:GetObject$/),
    ]);
  });

  it('REQ-SEC-011 WP-608c AC4 fails on a planted wildcard principal, in a resource policy or a trust policy', () => {
    const template = planted((stack) => {
      const bucket = new Bucket(stack, 'Bucket');
      bucket.addToResourcePolicy(
        new PolicyStatement({
          principals: [new AnyPrincipal()],
          actions: ['s3:GetObject'],
          resources: [bucket.arnForObjects('*')],
        }),
      );
      new Role(stack, 'Open', { assumedBy: new AnyPrincipal() });
    });
    const found = wildcardPrincipalViolations(template);
    expect(found).toHaveLength(2);
    expect(found.join('\n')).toMatch(/Bucket.*s3:GetObject/);
    expect(found.join('\n')).toMatch(/Open.*sts:AssumeRole/);
  });

  it('REQ-SEC-011 WP-608c AC4 Q-775 only the console server URL may allow anyone, and only in the web stack', () => {
    expect(WILDCARD_PRINCIPAL_ALLOW_LIST.map((a) => `${a.stack}/${a.idPrefix}`)).toEqual([
      'web/SiteServerinvokefunction',
    ]);
    const template = planted((stack) => {
      fn(stack, 'SiteServer').addPermission('invokefunction', { principal: new AnyPrincipal() });
    });
    expect(auditTemplates([{ stack: 'spur-test-web', template }]).violations).toEqual([]);
    expect(auditTemplates([{ stack: 'spur-test-api', template }]).violations).toHaveLength(1);
  });

  it('REQ-SEC-011 WP-608c AC4 a Deny with a wildcard principal (enforceSSL) is not a violation', () => {
    const template = planted((stack) => {
      new Bucket(stack, 'Bucket', { enforceSSL: true });
    });
    expect(wildcardPrincipalViolations(template)).toEqual([]);
  });

  it('REQ-SEC-011 WP-608c AC4 fails on a planted wildcard Lambda permission', () => {
    const template = planted((stack) => {
      fn(stack, 'Fn').addPermission('Anyone', { principal: new AnyPrincipal() });
    });
    expect(wildcardPrincipalViolations(template)).toEqual([
      expect.stringMatching(/lambda:InvokeFunction/),
    ]);
  });

  it('REQ-SEC-011 WP-608c AC4 fails on two functions sharing a role, also across stacks', () => {
    const template = planted((stack) => {
      const role = new Role(stack, 'Shared', {
        assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      });
      fn(stack, 'One', role);
      fn(stack, 'Two', role);
      fn(stack, 'Three');
    });
    expect(sharedRoleViolations([{ stack: 'planted', template }])).toEqual([
      expect.stringMatching(
        /^role planted\/Shared\w* is shared by planted\/One\w*, planted\/Two\w*$/,
      ),
    ]);
    const imported = { 'Fn::ImportValue': 'roleArn' };
    const byArn = (id: string) =>
      Template.fromJSON({
        Resources: { [id]: { Type: 'AWS::Lambda::Function', Properties: { Role: imported } } },
      });
    expect(
      sharedRoleViolations([
        { stack: 'a', template: byArn('F1') },
        { stack: 'b', template: byArn('F2') },
      ]),
    ).toHaveLength(1);
  });
});
