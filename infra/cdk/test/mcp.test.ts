import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT, type SpurStacks } from '../src/app.ts';
import {
  ENVIRONMENTS,
  type EnvironmentConfig,
  type EnvironmentConfigInput,
  parseEnvironmentConfig,
} from '../src/config/index.ts';
import { REPO_ROOT } from '../src/functions/bundle.ts';
import { smokeTestMcp } from '../src/mcp-smoke.ts';
import {
  API_FUNCTION_ENTRIES,
  AWS_MCP_PERSISTED_DOCUMENTS,
  apiEntryFor,
  MCP_DOCUMENTS,
} from '../src/stacks/api-stack.ts';
import { MCP_OAUTH_SCOPE } from '../src/stacks/auth-stack.ts';
import { MCP_FUNCTION_ENTRY, mcpResourceUrl } from '../src/stacks/mcp-stack.ts';
import { MCP_ALARM_SUFFIXES } from '../src/stacks/observability-stack.ts';
import { identityStatements, type PolicyStatementJson } from './iam.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthEnvironment,
  tempDir,
} from './synth.ts';

// WP-820: the hosted MCP server's infrastructure, off by default (Q-956), and the MCP manifest on
// every deployed API (deliverable 5, CR-094).

type Resource = { Type: string; Properties: Record<string, unknown> };
const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);
const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const json = (value: unknown) => JSON.stringify(value);

/** The environment variables of the function named `name` in `template`. */
function variablesOf(template: Template, name: string): Record<string, unknown> {
  const found = resources(template, 'AWS::Lambda::Function').find(
    ([, f]) => f.Properties.FunctionName === name,
  );
  if (found === undefined) throw new Error(`no function ${name}`);
  return (found[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
}

const DOMAIN = 'mcp.test.spur.invalid';
const CALLBACKS = ['https://claude.ai/api/mcp/auth_callback'];

/** The committed test config with `mcp` and the MCP app client set as given. */
function configWith(
  mcp: Record<string, unknown> | undefined,
  /** `null`: no MCP app client. */
  mcpClient: Record<string, unknown> | null = { callbackUrls: CALLBACKS },
): EnvironmentConfig {
  const input = structuredClone(ENVIRONMENTS.test) as EnvironmentConfigInput;
  // Unchecked on purpose: parseEnvironmentConfig validates it, and some cases are invalid.
  const loose = input as Record<string, unknown>;
  if (mcp !== undefined) loose.mcp = mcp;
  if (mcpClient !== null) (input.auth as Record<string, unknown>).mcpClient = mcpClient;
  return parseEnvironmentConfig({ ...input, account: DUMMY_ACCOUNTS.test });
}

function synth(config: EnvironmentConfig): { stacks: SpurStacks; templates: Template[] } {
  const app = new App({ outdir: tempDir('b820-synth-'), context: { ...SPUR_APP_CONTEXT } });
  const stacks = buildSpurApp(app, config, {
    functionCode: stubFunctionCode,
    webCode: stubWebCode,
    taskImage: stubTaskImage,
  });
  app.synth();
  const templates = Object.values(stacks)
    .filter((s) => s !== undefined)
    .map((s) => Template.fromStack(s));
  return { stacks, templates };
}

let enabled: ReturnType<typeof synth> | undefined;
/** The test environment with the hosted server on, synthesized once for this file. */
const on = () => {
  enabled ??= synth(configWith({ enabled: true, domainName: DOMAIN }));
  return enabled;
};
const mcpTemplate = () => {
  const stack = on().stacks.mcp;
  if (stack === undefined) throw new Error('no mcp stack');
  return Template.fromStack(stack);
};

describe('WP-820 deliverable 1 the mcp settings', () => {
  it('WP-820 Q-956 mcp.enabled is false by default, in every committed environment', () => {
    for (const env of ENVIRONMENT_NAMES) {
      expect(synthEnvironment(env).stacks.mcp).toBeUndefined();
    }
    expect(configWith(undefined, null).mcp).toMatchObject({ enabled: false });
  });

  it('WP-820 deliverable 1 turning it on needs a domain in the zone, apart from the others, and the MCP app client', () => {
    expect(() => configWith({ enabled: true })).toThrow(/mcp\.domainName: is required/);
    expect(() => configWith({ enabled: true, domainName: 'mcp.elsewhere.invalid' })).toThrow(
      /mcp\.domainName: must be in the hosted zone/,
    );
    expect(() => configWith({ enabled: true, domainName: 'api.test.spur.invalid' })).toThrow(
      /mcp\.domainName: must differ/,
    );
    expect(() => configWith({ enabled: true, domainName: DOMAIN }, null)).toThrow(
      /auth\.mcpClient: is required when mcp\.enabled/,
    );
    expect(() => configWith({ enabled: true, domainName: DOMAIN, extra: 1 })).toThrow();
    // Off, a domain may be named ahead of time.
    expect(configWith({ enabled: false, domainName: DOMAIN }).mcp.domainName).toBe(DOMAIN);
  });
});

describe('WP-820 AC1 off, no MCP resources', () => {
  /** Every template of an app, by stack name, as JSON. */
  const snapshot = (config: EnvironmentConfig) => {
    const { stacks, templates } = synth(config);
    return Object.fromEntries(
      Object.values(stacks)
        .filter((s) => s !== undefined)
        .map((s, i) => [s.stackName, templates[i]?.toJSON()]),
    );
  };

  it('WP-820 AC1 with mcp.enabled false the app has no MCP stack and synthesizes as without the setting (snapshot)', () => {
    const plain = snapshot(configWith(undefined, null));
    const off = snapshot(configWith({ enabled: false, domainName: DOMAIN }, null));
    expect(Object.keys(off)).toMatchInlineSnapshot(`
      [
        "spur-test-keys",
        "spur-test-auth",
        "spur-test-network",
        "spur-test-storage",
        "spur-test-data",
        "spur-test-tracking",
        "spur-test-search",
        "spur-test-analytics",
        "spur-test-migrate",
        "spur-test-workers",
        "spur-test-api",
        "spur-test-inbound",
        "spur-test-edge",
        "spur-test-web",
        "spur-test-observability",
      ]
    `);
    // Asset hashes aside, every template is the same as with no `mcp` setting at all.
    expect(json(off)).toBe(json(plain));
    const text = json(off);
    expect(text).not.toContain(DOMAIN);
    expect(text).not.toContain('spur-test-mcp');
    expect(text).not.toContain('apps/mcp/src/hosted-lambda.ts');
    expect(text).not.toContain('mcp-server');
  });

  it('WP-820 AC1 with the MCP app client but the server off, still no MCP stack, alarm or web ACL', () => {
    const { stacks, templates } = synth(configWith({ enabled: false }));
    expect(stacks.mcp).toBeUndefined();
    const named = (type: string, key: string) =>
      templates.flatMap((t) => resources(t, type).map(([, r]) => r.Properties[key]));
    // WP-819's app client is named spur-test-mcp; no function, API, web ACL or alarm is.
    expect(named('AWS::Lambda::Function', 'FunctionName')).not.toContain('spur-test-mcp');
    expect(named('AWS::ApiGateway::RestApi', 'Name')).toEqual([]);
    expect(named('AWS::WAFv2::WebACL', 'Name')).not.toContain('spur-test-mcp');
    expect(json(named('AWS::CloudWatch::Alarm', 'AlarmName'))).not.toContain('mcp');
  });

  it('WP-820 AC1 with a domain and the MCP app client but the server off, still no MCP stack, alarm or web ACL', () => {
    const { stacks, templates } = synth(configWith({ enabled: false, domainName: DOMAIN }));
    expect(stacks.mcp).toBeUndefined();
    const named = (type: string, key: string) =>
      templates.flatMap((t) => resources(t, type).map(([, r]) => r.Properties[key]));
    expect(named('AWS::Lambda::Function', 'FunctionName')).not.toContain('spur-test-mcp');
    expect(named('AWS::ApiGateway::RestApi', 'Name')).toEqual([]);
    expect(named('AWS::WAFv2::WebACL', 'Name')).not.toContain('spur-test-mcp');
    expect(json(named('AWS::CloudWatch::Alarm', 'AlarmName'))).not.toContain('mcp');
    const text = json(templates.map((t) => t.toJSON()));
    expect(text).not.toContain(DOMAIN);
    expect(text).not.toContain('apps/mcp/src/hosted-lambda.ts');
  });
});

describe('WP-820 deliverable 2 on, the function, its role and its route', () => {
  const fn = (): Resource => {
    const found = resources(mcpTemplate(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === 'spur-test-mcp',
    );
    if (found === undefined) throw new Error('no mcp function');
    return found[1];
  };

  it('WP-820 deliverable 2 the function runs the WP-819 handler outside the VPC with the hosted environment', () => {
    const props = fn().Properties;
    expect(props.VpcConfig).toBeUndefined();
    expect(props.Timeout).toBe(29);
    const vars = (props.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(vars).toMatchObject({
      SPUR_API_URL: 'https://api.test.spur.invalid',
      SPUR_MCP_RESOURCE_URL: `https://${DOMAIN}/mcp`,
      SPUR_MCP_OIDC_SCOPES: MCP_OAUTH_SCOPE,
      SPUR_MCP_CALLS_PER_MINUTE: '60',
      SPUR_MCP_ALLOWED_ORIGINS: '',
    });
    // From the auth stack: the pool's issuer and the MCP app client (the audience).
    expect(json(vars.SPUR_OIDC_ISSUER)).toContain('spur-test-auth:');
    expect(json(vars.SPUR_MCP_OIDC_AUDIENCE)).toContain('spur-test-auth:');
    // No AWS resource, no API key, no secret in the environment.
    expect(Object.keys(vars).filter((k) => /ARN|TABLE|BUCKET|QUEUE|SECRET|KEY/.test(k))).toEqual(
      [],
    );
    expect(mcpResourceUrl(configWith({ enabled: true, domainName: DOMAIN }))).toBe(
      `https://${DOMAIN}/mcp`,
    );
    expect(() => mcpResourceUrl(configWith(undefined))).toThrow(/mcp\.domainName/);
    expect(MCP_FUNCTION_ENTRY).toEqual({
      path: 'apps/mcp/src/hosted-lambda.ts',
      scriptSandbox: false,
      compiles: false,
    });
  });

  it('WP-820 deliverable 1 allowed origins and the call limit come from the config', () => {
    const { stacks } = synth(
      configWith({
        enabled: true,
        domainName: DOMAIN,
        callsPerMinute: 30,
        allowedOrigins: ['https://claude.ai', 'https://chat.example.com'],
      }),
    );
    const template = Template.fromStack(stacks.mcp as NonNullable<SpurStacks['mcp']>);
    expect(variablesOf(template, 'spur-test-mcp')).toMatchObject({
      SPUR_MCP_CALLS_PER_MINUTE: '30',
      SPUR_MCP_ALLOWED_ORIGINS: 'https://claude.ai,https://chat.example.com',
    });
  });

  it('WP-820 AC2 REQ-SEC-011 the role has no DynamoDB, S3, Secrets Manager, Aurora or KMS permission', () => {
    const template = mcpTemplate();
    const roleId = (fn().Properties.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0];
    const [, role] = resources(template, 'AWS::IAM::Role').find(([id]) => id === roleId) ?? [];
    expect(role?.Properties.RoleName).toBe('spur-test-mcp');
    expect(role?.Properties.ManagedPolicyArns).toBeUndefined();
    const statements: PolicyStatementJson[] = identityStatements(template)
      .filter(({ id }) => {
        const policy = template.findResources('AWS::IAM::Policy')[id] as Resource | undefined;
        return id === roleId || json(policy?.Properties.Roles).includes(`"${roleId}"`);
      })
      .map(({ statement }) => statement);
    const actions = statements.flatMap((s) => asArray(s.Action));
    expect(actions.length).toBeGreaterThan(0);
    const forbidden = /^(dynamodb|s3|secretsmanager|rds|rds-data|rds-db|kms|ssm|sqs|es):/i;
    expect(actions.filter((a) => forbidden.test(a))).toEqual([]);
    // Only its own log group and active tracing.
    expect([...new Set(actions.map((a) => a.split(':')[0]))].sort()).toEqual(['logs', 'xray']);
    for (const s of statements.filter((s) =>
      asArray(s.Action).some((a) => a.startsWith('logs:')),
    )) {
      expect(json(s.Resource)).toContain('ServerLogs');
    }
  });

  it('WP-820 deliverable 2 a regional REST API on the MCP domain only, with stage throttling and the MCP paths', () => {
    const template = mcpTemplate();
    const [, api] = resources(template, 'AWS::ApiGateway::RestApi')[0] ?? [];
    expect(api?.Properties).toMatchObject({
      Name: 'spur-test-mcp',
      DisableExecuteApiEndpoint: true,
      EndpointConfiguration: { Types: ['REGIONAL'] },
    });
    expect(resources(template, 'AWS::ApiGateway::Account')).toEqual([]);
    const [, stage] = resources(template, 'AWS::ApiGateway::Stage')[0] ?? [];
    expect(stage?.Properties).toMatchObject({
      StageName: 'live',
      MethodSettings: [
        expect.objectContaining({
          HttpMethod: '*',
          ResourcePath: '/*',
          ThrottlingRateLimit: 100,
          ThrottlingBurstLimit: 200,
          DataTraceEnabled: false,
          LoggingLevel: 'OFF',
        }),
      ],
    });
    const paths = resources(template, 'AWS::ApiGateway::Resource').map(
      ([, r]) => r.Properties.PathPart,
    );
    expect(paths.sort()).toEqual(['.well-known', 'mcp', 'mcp', 'oauth-protected-resource']);
    const methods = resources(template, 'AWS::ApiGateway::Method').map(([, m]) => ({
      method: m.Properties.HttpMethod,
      proxy: (m.Properties.Integration as { Type: string }).Type,
    }));
    expect(methods.map((m) => m.method).sort()).toEqual(['DELETE', 'GET', 'GET', 'GET', 'POST']);
    expect(new Set(methods.map((m) => m.proxy))).toEqual(new Set(['AWS_PROXY']));
    const [, domain] = resources(template, 'AWS::ApiGateway::DomainName')[0] ?? [];
    expect(domain?.Properties).toMatchObject({
      DomainName: DOMAIN,
      EndpointConfiguration: { Types: ['REGIONAL'] },
      SecurityPolicy: 'TLS_1_2',
    });
    expect(resources(template, 'AWS::ApiGateway::BasePathMapping')).toHaveLength(1);
    const records = resources(template, 'AWS::Route53::RecordSet').map(([, r]) => r.Properties);
    expect(records.map((r) => r.Type).sort()).toEqual(['A', 'AAAA']);
    expect(records.every((r) => r.Name === `${DOMAIN}.`)).toBe(true);
    // Only API Gateway may invoke the function, from this API.
    const [apiId] = resources(template, 'AWS::ApiGateway::RestApi')[0] ?? [];
    const permissions = resources(template, 'AWS::Lambda::Permission');
    expect(permissions.length).toBeGreaterThan(0);
    for (const [, permission] of permissions) {
      expect(permission.Properties.Principal).toBe('apigateway.amazonaws.com');
      expect(json(permission.Properties.SourceArn)).toContain(`{"Ref":"${apiId}"}`);
    }
  });
});

describe('WP-820 AC3 the web ACL', () => {
  type Rule = {
    name: string;
    statement: {
      rateBasedStatement?: { aggregateKeyType: string; limit: number };
      managedRuleGroupStatement?: { vendorName: string; name: string };
    };
  };
  const managedGroups = (rules: Rule[]) =>
    new Set(
      rules.flatMap((r) => {
        const group = r.statement.managedRuleGroupStatement;
        return group === undefined ? [] : [`${group.vendorName}/${group.name}`];
      }),
    );
  const rulesOf = (template: Template, name: string): Rule[] => {
    const [, acl] =
      resources(template, 'AWS::WAFv2::WebACL').find(([, a]) => a.Properties.Name === name) ?? [];
    if (acl === undefined) throw new Error(`no web ACL ${name}`);
    return (acl.Properties.Rules as Record<string, unknown>[]).map((r) => ({
      name: String(r.Name),
      statement: lowerKeys(r.Statement) as Rule['statement'],
    }));
  };

  it('WP-820 AC3 the route has a regional web ACL with a per-IP rate rule and the same managed rule groups as the API', () => {
    const template = mcpTemplate();
    const [, acl] = resources(template, 'AWS::WAFv2::WebACL')[0] ?? [];
    expect(acl?.Properties).toMatchObject({ Name: 'spur-test-mcp', Scope: 'REGIONAL' });
    // The pattern WAF requires of a description (CloudFormation validation).
    expect(String(acl?.Properties.Description)).toMatch(
      /^[a-zA-Z0-9=:#@/\-,.][a-zA-Z0-9+=:#@/\-,.\s]+[a-zA-Z0-9+=:#@/\-,.]{1,256}$/,
    );
    const rules = rulesOf(template, 'spur-test-mcp');
    const perIp = rules.find((r) => r.statement.rateBasedStatement?.aggregateKeyType === 'IP');
    expect(perIp?.statement.rateBasedStatement?.limit).toBe(3000);
    const api = rulesOf(Template.fromStack(on().stacks.edge), 'spur-test-api');
    expect(managedGroups(rules)).toEqual(managedGroups(api));
    expect(managedGroups(rules).size).toBeGreaterThan(0);
    // Associated with the route's stage.
    const [, association] = resources(template, 'AWS::WAFv2::WebACLAssociation')[0] ?? [];
    expect(json(association?.Properties.WebACLArn)).toContain('WebAcl');
    expect(json(association?.Properties.ResourceArn)).toContain('/stages/');
    expect(json(association?.Properties.ResourceArn)).toContain('ApiDeploymentStagelive');
  });

  it('WP-820 AC3 the per-IP limit comes from the config', () => {
    const { stacks } = synth(configWith({ enabled: true, domainName: DOMAIN, perIpLimit: 500 }));
    const template = Template.fromStack(stacks.mcp as NonNullable<SpurStacks['mcp']>);
    const perIp = rulesOf(template, 'spur-test-mcp').find((r) => r.statement.rateBasedStatement);
    expect(perIp?.statement.rateBasedStatement?.limit).toBe(500);
  });
});

/** WAF properties in the template are PascalCase; the rule shapes are compared camelCase. */
function lowerKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lowerKeys);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k.charAt(0).toLowerCase() + k.slice(1), lowerKeys(v)]),
  );
}

describe('WP-820 deliverable 3 AC4 alarms and the runbook', () => {
  const runbook = () => readFileSync(join(REPO_ROOT, 'docs/runbooks/mcp-server.md'), 'utf8');
  const alarms = () =>
    resources(Template.fromStack(on().stacks.observability), 'AWS::CloudWatch::Alarm')
      .map(([, a]) => a.Properties)
      .filter((a) => String(a.AlarmName).startsWith('spur-test-mcp-server'));

  it('WP-820 deliverable 3 error rate, 5xx and throttle alarms on the topic, watching the MCP function and route', () => {
    const found = alarms();
    expect(found.map((a) => a.AlarmName).sort()).toEqual(
      MCP_ALARM_SUFFIXES.map((s) => `spur-test-mcp-server-${s}`).sort(),
    );
    const names = new Set(
      resources(mcpTemplate(), 'AWS::Lambda::Function').map(([, f]) => f.Properties.FunctionName),
    );
    const apis = new Set(
      resources(mcpTemplate(), 'AWS::ApiGateway::RestApi').map(([, a]) => a.Properties.Name),
    );
    for (const alarm of found) {
      expect(json(alarm.AlarmActions)).toContain('AlarmTopic');
      const dims = [
        ...asArray(alarm.Dimensions as { Name: string; Value: unknown }[] | undefined),
        ...asArray(alarm.Metrics as { MetricStat?: { Metric: { Dimensions?: unknown[] } } }[])
          .flatMap((m) => m.MetricStat?.Metric.Dimensions ?? [])
          .map((d) => d as { Name: string; Value: unknown }),
      ];
      expect(dims.length).toBeGreaterThan(0);
      for (const d of dims) {
        if (d.Name === 'FunctionName') expect(names.has(d.Value)).toBe(true);
        else if (d.Name === 'ApiName') expect(apis.has(d.Value)).toBe(true);
        else expect(d).toEqual({ Name: 'Stage', Value: 'live' });
      }
    }
    // The dashboard's Lambda panels include the MCP function.
    expect(json(Template.fromStack(on().stacks.observability).toJSON())).toContain(
      '\\"FunctionName\\",\\"spur-test-mcp\\"',
    );
  });

  it('WP-820 AC4 every MCP alarm has a section in docs/runbooks/mcp-server.md, linked from its description', () => {
    const text = runbook();
    expect(text).toContain('`spur:alarm-id` = `mcp-server`');
    for (const alarm of alarms()) {
      const section = String(alarm.AlarmName).slice('spur-test-'.length);
      expect({ section, heading: text.includes(`\n### ${section}\n`) }).toEqual({
        section,
        heading: true,
      });
      expect(String(alarm.AlarmDescription)).toContain(`docs/runbooks/mcp-server.md#${section}`);
      const tags = alarm.Tags as { Key: string; Value: string }[];
      expect(tags).toContainEqual({ Key: 'spur:alarm-id', Value: 'mcp-server' });
    }
    // Other alarms keep their whole-file runbook link.
    const other = resources(
      Template.fromStack(on().stacks.observability),
      'AWS::CloudWatch::Alarm',
    ).find(([, a]) => a.Properties.AlarmName === 'spur-test-error-rate');
    expect(String(other?.[1].Properties.AlarmDescription)).toMatch(/error-rate\.md$/);
  });
});

describe('WP-820 deliverable 4 the deploy smoke test', () => {
  const METADATA = `https://${DOMAIN}/.well-known/oauth-protected-resource/mcp`;
  const answers = (metadata: Response, refused: Response) => {
    const seen: string[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${url} ${init?.headers ? json(init.headers) : ''}`);
      return url === METADATA ? metadata : refused;
    };
    return { seen, fetchFn };
  };
  const ok = () =>
    new Response(JSON.stringify({ resource: `https://${DOMAIN}/mcp` }), { status: 200 });
  const challenge = () =>
    new Response('{}', {
      status: 401,
      headers: { 'www-authenticate': `Bearer resource_metadata="${METADATA}"` },
    });

  it('WP-820 deliverable 4 passes on the metadata and a 401 that names it, sending no credential', async () => {
    const { seen, fetchFn } = answers(ok(), challenge());
    expect(await smokeTestMcp(DOMAIN, fetchFn)).toEqual([]);
    expect(seen).toHaveLength(2);
    expect(seen.join('\n').toLowerCase()).not.toContain('authorization');
  });

  it('WP-820 deliverable 4 names each problem: a wrong status, a wrong resource, no challenge, no answer', async () => {
    const { fetchFn: missing } = answers(new Response('', { status: 404 }), challenge());
    expect(await smokeTestMcp(DOMAIN, missing)).toEqual([`${METADATA} answered 404, not 200`]);
    const { fetchFn: other } = answers(
      new Response(JSON.stringify({ resource: 'https://x.invalid/mcp' }), { status: 200 }),
      new Response('{}', { status: 200 }),
    );
    expect(await smokeTestMcp(DOMAIN, other)).toEqual([
      `${METADATA} does not name the resource https://${DOMAIN}/mcp`,
      `https://${DOMAIN}/mcp without a token answered 200, not 401`,
    ]);
    const { fetchFn: bare } = answers(ok(), new Response('{}', { status: 401 }));
    expect(await smokeTestMcp(DOMAIN, bare)).toEqual([
      `https://${DOMAIN}/mcp 401 does not name the resource metadata`,
    ]);
    const down = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await smokeTestMcp(DOMAIN, down)).toEqual([
      `https://${DOMAIN} could not be reached: TypeError`,
    ]);
  });

  it('WP-820 deliverable 4 the deploy workflow runs it in every deploy job, after the new code goes live', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/deploy.yml'), 'utf8');
    const jobs = workflow
      .split(/\n {2}(?=\w+:\n)/)
      .filter((j) => j.includes('Switch in the new code'));
    expect(jobs).toHaveLength(3);
    for (const job of jobs) {
      const switchAt = job.indexOf('Switch in the new code');
      const smokeAt = job.indexOf('node infra/cdk/bin/mcp-smoke.ts');
      expect(smokeAt).toBeGreaterThan(switchAt);
    }
  });
});

describe.each(ENVIRONMENT_NAMES)('WP-820 AC6 the MCP manifest on the API (%s)', (env) => {
  const apiVariables = () => variablesOf(synthEnvironment(env).templates.api, `spur-${env}-api`);

  it('WP-820 AC6 REQ-API-006 REQ-MCP-004 SPUR_MCP_PERSISTED_DOCUMENTS names a bundled copy of apps/mcp/persisted-documents.json', () => {
    const value = apiVariables().SPUR_MCP_PERSISTED_DOCUMENTS;
    expect(value).toBe('/var/task/persisted/mcp.json');
    expect(AWS_MCP_PERSISTED_DOCUMENTS).toBe(value);
    expect(MCP_DOCUMENTS).toEqual({
      from: 'apps/mcp/persisted-documents.json',
      to: 'persisted/mcp.json',
    });
    // The synthesized api function's entry copies that file to that path.
    const apiEntries = synthEnvironment(env).entries.filter(
      (e) => e.path === 'apps/api/src/lambda.ts',
    );
    expect(apiEntries).toHaveLength(1);
    const copied = (apiEntries[0]?.files ?? []).filter((f) => `/var/task/${f.to}` === value);
    expect(copied).toEqual([MCP_DOCUMENTS]);
    expect(apiEntryFor(env).files).toContainEqual(MCP_DOCUMENTS);
    expect(API_FUNCTION_ENTRIES.api.files).toContainEqual(MCP_DOCUMENTS);
    // The source is the committed manifest, a non-empty map of hashes to operations.
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, MCP_DOCUMENTS.from), 'utf8'),
    ) as Record<string, string>;
    expect(Object.keys(manifest).length).toBeGreaterThan(0);
    expect(Object.keys(manifest).every((k) => /^sha256:[0-9a-f]{64}$/.test(k))).toBe(true);
  });

  it('WP-820 AC6 the import function, which serves no GraphQL, does not get it', () => {
    const vars = variablesOf(synthEnvironment(env).templates.api, `spur-${env}-import`);
    expect(vars.SPUR_MCP_PERSISTED_DOCUMENTS).toBeUndefined();
  });
});
