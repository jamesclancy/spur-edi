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
  // The large task's execution role logs in to ECR to pull its image (WP-709b); the action has
  // no resource-level permissions. The pull actions themselves name the repository.
  'ecr:GetAuthorizationToken': 'no resource-level permissions',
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

type PolicyLike = { Statement?: (PolicyStatementJson & { Principal?: unknown })[] };

const isWildcardPrincipal = (principal: unknown): boolean => {
  if (principal === '*') return true;
  if (typeof principal !== 'object' || principal === null) return false;
  return Object.values(principal).some((v) => asArray(v as unknown).includes('*'));
};

/** Every policy document inside a resource's properties, also one written as a JSON string. */
function policyDocuments(value: unknown, out: PolicyLike[] = []): PolicyLike[] {
  if (typeof value === 'string' && value.includes('"Statement"')) {
    try {
      policyDocuments(JSON.parse(value), out);
    } catch {
      // not JSON: a plain string that mentions Statement
    }
  } else if (Array.isArray(value)) {
    for (const v of value) policyDocuments(v, out);
  } else if (typeof value === 'object' && value !== null) {
    if (Array.isArray((value as PolicyLike).Statement)) out.push(value as PolicyLike);
    else for (const v of Object.values(value)) policyDocuments(v, out);
  }
  return out;
}

/**
 * Statements that allow anyone (`Principal: "*"` or `{ AWS: "*" }`) in any resource or trust
 * policy, and Lambda permissions for `*`, as `<logical id>: <action>` (REQ-SEC-011). A Deny for
 * anyone, such as a bucket's TLS-only rule, is fine.
 */
export function wildcardPrincipalViolations(template: Template): string[] {
  const violations: string[] = [];
  for (const [id, resource] of Object.entries(template.toJSON().Resources ?? {})) {
    const { Type, Properties } = resource as { Type: string; Properties?: Record<string, unknown> };
    if (Type === 'AWS::Lambda::Permission' && Properties?.Principal === '*') {
      violations.push(`${id}: ${String(Properties.Action)}`);
    }
    for (const document of policyDocuments(Properties)) {
      for (const statement of document.Statement ?? []) {
        if (statement.Effect !== 'Allow' || !isWildcardPrincipal(statement.Principal)) continue;
        for (const action of asArray(statement.Action)) violations.push(`${id}: ${action}`);
      }
    }
  }
  return violations;
}

/**
 * Resources that may allow anyone, by stack (`spur-<env>-<stack>`) and logical id prefix, each
 * with its reason (REQ-SEC-011). Nothing else may.
 */
export const WILDCARD_PRINCIPAL_ALLOW_LIST: readonly {
  stack: string;
  idPrefix: string;
  reason: string;
}[] = [
  {
    stack: 'web',
    idPrefix: 'SiteServerinvokefunction',
    reason:
      "Q-775: the console server's public function URL; CloudFront's origin header guards it " +
      '(origin access control would need a body hash browsers do not send)',
  },
];

const allowedWildcardPrincipal = (stack: string, violation: string): boolean =>
  WILDCARD_PRINCIPAL_ALLOW_LIST.some(
    (a) => stack.endsWith(`-${a.stack}`) && violation.startsWith(a.idPrefix),
  );

export interface StackTemplate {
  readonly stack: string;
  readonly template: Template;
}

/** Functions that share a role, across all the given stacks (REQ-SEC-011: one role per Lambda). */
export function sharedRoleViolations(stacks: readonly StackTemplate[]): string[] {
  const byRole = new Map<string, string[]>();
  for (const { stack, template } of stacks) {
    for (const [id, fn] of Object.entries(template.findResources('AWS::Lambda::Function'))) {
      const role = (fn as { Properties: { Role?: unknown } }).Properties.Role;
      const att = (role as { 'Fn::GetAtt'?: [string, string] } | undefined)?.['Fn::GetAtt'];
      const key = att !== undefined ? `${stack}/${att[0]}` : JSON.stringify(role);
      byRole.set(key, [...(byRole.get(key) ?? []), `${stack}/${id}`]);
    }
  }
  return [...byRole]
    .filter(([, fns]) => fns.length > 1)
    .map(([role, fns]) => `role ${role} is shared by ${fns.sort().join(', ')}`);
}

/**
 * The REQ-SEC-011 audit of an environment's stacks (WP-608c AC4): wildcard resources outside the
 * allow-list, wildcard principals and shared roles, each violation prefixed with its stack.
 */
export function auditTemplates(stacks: readonly StackTemplate[]): {
  stacks: string[];
  functions: number;
  violations: string[];
} {
  const violations = [
    ...stacks.flatMap(({ stack, template }) => [
      ...wildcardResourceViolations(template).map((v) => `${stack}: wildcard resource ${v}`),
      ...wildcardPrincipalViolations(template)
        .filter((v) => !allowedWildcardPrincipal(stack, v))
        .map((v) => `${stack}: wildcard principal ${v}`),
    ]),
    ...sharedRoleViolations(stacks),
  ];
  const functions = stacks.reduce(
    (n, { template }) => n + Object.keys(template.findResources('AWS::Lambda::Function')).length,
    0,
  );
  return { stacks: stacks.map((s) => s.stack), functions, violations };
}
