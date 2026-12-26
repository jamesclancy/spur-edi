import type { Template } from 'aws-cdk-lib/assertions';
import { VPC_ACCESS_ACTIONS } from '../src/constructs/spur-function.ts';

/**
 * Actions that may name `Resource: "*"` because AWS requires it (REQ-SEC-011). Every entry says
 * why. Reused by the assertion tests of later stacks (WP-602b, WP-602c, WP-603, WP-609).
 */
export const WILDCARD_RESOURCE_ALLOW_LIST: Readonly<Record<string, string>> = {
  // The DynamoDB Streams event source lists the table's streams; ListStreams has no
  // resource-level permissions.
  'dynamodb:ListStreams': 'no resource-level permissions',
  // Activates the SES receipt rule set (WP-602c); the action has no resource-level permissions.
  'ses:SetActiveReceiptRuleSet': 'no resource-level permissions',
  // Active tracing (WP-605): X-Ray's write actions have no resource-level permissions.
  'xray:PutTraceSegments': 'no resource-level permissions',
  'xray:PutTelemetryRecords': 'no resource-level permissions',
  ...Object.fromEntries(
    VPC_ACCESS_ACTIONS.map((action) => [
      action,
      // Lambda manages a VPC function's network interfaces with these; the Describe actions have
      // no resource-level permissions and Lambda checks the rest on any resource.
      'Lambda VPC access (as AWSLambdaVPCAccessExecutionRole)',
    ]),
  ),
};

export interface PolicyStatementJson {
  Effect: string;
  Action: string | string[];
  Resource?: unknown;
  Condition?: unknown;
}

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** Every identity policy statement of a template: policies, managed policies, inline role policies. */
export function identityStatements(
  template: Template,
): { id: string; statement: PolicyStatementJson }[] {
  const out: { id: string; statement: PolicyStatementJson }[] = [];
  const add = (id: string, document: unknown) => {
    const statements = (document as { Statement?: PolicyStatementJson[] } | undefined)?.Statement;
    for (const statement of statements ?? []) out.push({ id, statement });
  };
  for (const type of ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy']) {
    for (const [id, resource] of Object.entries(template.findResources(type))) {
      add(id, (resource as { Properties: { PolicyDocument: unknown } }).Properties.PolicyDocument);
    }
  }
  for (const [id, resource] of Object.entries(template.findResources('AWS::IAM::Role'))) {
    const props = (resource as { Properties: { Policies?: { PolicyDocument: unknown }[] } })
      .Properties;
    for (const policy of props.Policies ?? []) add(id, policy.PolicyDocument);
  }
  return out;
}

/**
 * The statements that allow an action on `Resource: "*"` outside the allow-list, as
 * `<logical id>: <action>`; empty when the template is clean (REQ-SEC-011).
 */
export function wildcardResourceViolations(template: Template): string[] {
  const violations: string[] = [];
  for (const { id, statement } of identityStatements(template)) {
    if (statement.Effect !== 'Allow') continue;
    if (!asArray(statement.Resource as string | string[]).includes('*')) continue;
    for (const action of asArray(statement.Action)) {
      if (WILDCARD_RESOURCE_ALLOW_LIST[action] === undefined) violations.push(`${id}: ${action}`);
    }
  }
  return violations;
}

/** The wildcard-resource actions a template uses, all of them on the allow-list. */
export function wildcardActions(template: Template): string[] {
  const actions = new Set<string>();
  for (const { statement } of identityStatements(template)) {
    if (statement.Effect !== 'Allow') continue;
    if (!asArray(statement.Resource as string | string[]).includes('*')) continue;
    for (const action of asArray(statement.Action)) actions.add(action);
  }
  return [...actions].sort();
}
