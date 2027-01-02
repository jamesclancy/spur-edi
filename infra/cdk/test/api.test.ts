import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { awsAdapterEnvSchema } from '@spur/adapters-aws';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it, onTestFinished } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import { loadEnvironmentConfig, parseEnvironmentConfig } from '../src/config/index.ts';
import { forbiddenEnvironmentVariable } from '../src/constructs/spur-function.ts';
import { REPO_ROOT } from '../src/functions/bundle.ts';
import {
  AWS_PERSISTED_DOCUMENTS,
  apiEntryFor,
  HOLDOUT_RUNNER_DOCUMENTS,
  PROVIDER_RECONCILE_SCHEDULE_INPUT,
  persistedDocumentsFor,
} from '../src/stacks/api-stack.ts';
import { BUNDLED_ENTRIES } from '../src/stacks/entries.ts';
import {
  identityStatements,
  type PolicyStatementJson,
  wildcardActions,
  wildcardResourceViolations,
} from './iam.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthEnvironment,
} from './synth.ts';

type Resource = { Type: string; Properties: Record<string, unknown> };

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);

const json = (value: unknown) => JSON.stringify(value);

describe.each(ENVIRONMENT_NAMES)('api stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.api;
  const fn = (name: string): [string, Resource] => {
    const found = resources(template(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-${name}`,
    );
    if (found === undefined) throw new Error(`no function ${name}`);
    return found;
  };
  const variables = (name: string) =>
    (fn(name)[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  const roleId = (name: string) =>
    (fn(name)[1].Properties.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0];
  const statements = (name: string): PolicyStatementJson[] =>
    resources(template(), 'AWS::IAM::Policy')
      .filter(([, p]) => json(p.Properties.Roles).includes(`"${roleId(name)}"`))
      .flatMap(
        ([, p]) => (p.Properties.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement,
      );
  const withAction = (name: string, prefix: string) =>
    statements(name).filter((s) => asArray(s.Action).some((a) => a.startsWith(prefix)));

  it('REQ-API-010 AC1 WP-821 the HTTP API routes /graphql, /healthz, /readyz and POST /sync/... to api and POST /inbound/{tenant}/{channel} to inbound-http', () => {
    const t = template();
    const [api] = resources(t, 'AWS::ApiGatewayV2::Api');
    expect(api?.[1].Properties).toMatchObject({ ProtocolType: 'HTTP', Name: `spur-${env}-api` });
    const integrations = Object.fromEntries(
      resources(t, 'AWS::ApiGatewayV2::Integration').map(([id, i]) => [id, i.Properties]),
    );
    const target = (routeKey: string) => {
      const route = resources(t, 'AWS::ApiGatewayV2::Route').find(
        ([, r]) => r.Properties.RouteKey === routeKey,
      );
      if (route === undefined) throw new Error(`no route ${routeKey}`);
      const integrationId = json(route[1].Properties.Target).match(/"Ref":"([^"]+)"/)?.[1] ?? '';
      const integration = integrations[integrationId] as Record<string, unknown>;
      expect(integration.PayloadFormatVersion).toBe('2.0');
      return json(integration.IntegrationUri);
    };
    const [apiId] = fn('api');
    const [inboundId] = fn('inbound-http');
    for (const key of ['ANY /graphql', 'GET /healthz', 'GET /readyz']) {
      expect(target(key)).toContain(apiId);
    }
    expect(target('POST /inbound/{tenant}/{channel}')).toContain(inboundId);
    // WP-821 (REQ-API-015): the synchronous endpoints run in the API function.
    for (const key of ['POST /sync/{tenant}/validate', 'POST /sync/{tenant}/translate']) {
      expect(target(key)).toContain(apiId);
    }
    expect(
      resources(t, 'AWS::ApiGatewayV2::Route')
        .map(([, r]) => r.Properties.RouteKey)
        .sort(),
    ).toEqual([
      'ANY /graphql',
      'GET /healthz',
      'GET /readyz',
      'POST /inbound/{tenant}/{channel}',
      'POST /sync/{tenant}/translate',
      'POST /sync/{tenant}/validate',
    ]);
  });

  it('REQ-CON-008 AC1 access logs go to CloudWatch as JSON without bodies or credential headers', () => {
    const [stage] = resources(template(), 'AWS::ApiGatewayV2::Stage');
    const settings = stage?.[1].Properties.AccessLogSettings as {
      Format: string;
      DestinationArn: unknown;
    };
    expect(json(settings.DestinationArn)).toMatch(/AccessLogs/);
    const format = JSON.parse(settings.Format) as Record<string, string>;
    expect(format).toMatchObject({ requestId: '$context.requestId', status: '$context.status' });
    expect(settings.Format).not.toMatch(
      /body|authorization|header|identity\.(apiKey|user)|authorizer/i,
    );
  });

  it('section 4 Q-701 AC2 api and inbound-http run in the application subnets with the API security group', () => {
    for (const name of ['api', 'inbound-http']) {
      const vpc = fn(name)[1].Properties.VpcConfig as {
        SubnetIds: unknown[];
        SecurityGroupIds: unknown[];
      };
      expect(vpc.SubnetIds).toHaveLength(config.availabilityZones.length);
      for (const subnet of vpc.SubnetIds) expect(json(subnet)).toMatch(/applicationSubnet/);
      expect(json(vpc.SecurityGroupIds)).toContain('ApiSecurityGroup');
      expect(json(vpc.SecurityGroupIds)).not.toMatch(/Channel|Migrate|Database/);
    }
  });

  it('section 4 Q-701 AC2 api reaches RDS Proxy and no function reaches the cluster directly', () => {
    expect(json(variables('api').SPUR_DATABASE_HOST)).toMatch(/ProxyEndpoint|Proxy/);
    expect(json(template().toJSON())).not.toMatch(
      /ClusterEndpoint|db-cluster-endpoint|ReaderEndpoint/,
    );
    // The API group's egress: HTTPS and the proxy's port to the proxy group, nothing else (Q-701).
    const network = synthEnvironment(env).templates.network;
    const [, group] = resources(network, 'AWS::EC2::SecurityGroup').find(([id]) =>
      id.startsWith('ApiSecurityGroup'),
    ) as [string, Resource];
    // Inline rules, and the separate rules that name another group.
    const egress = [
      ...(group.Properties.SecurityGroupEgress as Record<string, unknown>[]),
      ...resources(network, 'AWS::EC2::SecurityGroupEgress')
        .filter(([, r]) => json(r.Properties.GroupId).includes('ApiSecurityGroup'))
        .map(([, r]) => r.Properties),
    ];
    expect(
      egress.map((e) => [
        e.IpProtocol,
        e.FromPort,
        e.ToPort,
        e.CidrIp ?? json(e.DestinationSecurityGroupId),
      ]),
    ).toEqual([
      ['tcp', 443, 443, '0.0.0.0/0'],
      ['tcp', 5432, 5432, expect.stringContaining('RdsProxySecurityGroup')],
    ]);
    // The cluster admits only RDS Proxy and migrate (WP-601b), so the API group never appears.
    const data = synthEnvironment(env).templates.data;
    for (const [, rule] of resources(data, 'AWS::EC2::SecurityGroupIngress')) {
      expect(json(rule.Properties.SourceSecurityGroupId)).not.toContain('ApiSecurityGroup');
    }
  });

  it('REQ-SEC-003 Q-692 P6 note 3 AC3 no function has SPUR_DATABASE_URL, a password or NODE_TLS_REJECT_UNAUTHORIZED', () => {
    for (const [, f] of resources(template(), 'AWS::Lambda::Function')) {
      const vars = (f.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
      for (const [key, value] of Object.entries(vars)) {
        expect(forbiddenEnvironmentVariable(key)).toBeUndefined();
        expect(json(value)).not.toMatch(/resolve:secretsmanager|SecretString|postgres:\/\//);
      }
    }
    expect(json(variables('api').SPUR_DATABASE_SECRET_ARN)).toMatch(/AppSecret/);
    expect(variables('inbound-http').SPUR_DATABASE_SECRET_ARN).toBeUndefined();
  });

  it('REQ-SEC-003 Q-692 AC3 WP-603 AC6 api may read only the application secret among the database secrets, and the origin secret; inbound-http only the origin secret', () => {
    const reads = (name: string) =>
      withAction(name, 'secretsmanager:')
        .filter((s) => asArray(s.Action).includes('secretsmanager:GetSecretValue'))
        .flatMap((s) => asArray(s.Resource))
        .map(json);
    const api = reads('api');
    expect(api.filter((r) => r.includes('/db/') || r.includes('Secret')).length).toBeGreaterThan(0);
    const own = [`spur/${env}/channels/*`, `spur/${env}/webhooks/*`];
    expect(api.filter((r) => !own.some((p) => r.includes(p)))).toEqual([
      expect.stringMatching(/AppSecret/),
      expect.stringMatching(/OriginSecret/),
    ]);
    expect(json(statements('api'))).not.toMatch(/OwnerSecret|db\/owner/);
    expect(reads('inbound-http').filter((r) => !r.includes(`spur/${env}/channels/*`))).toEqual([
      expect.stringMatching(/OriginSecret/),
    ]);
  });

  it('WP-809 AC6 REQ-SEC-011 only the api role may manage identity providers, only on the pool', () => {
    const found = Object.entries(synthEnvironment(env).templates).flatMap(([stack, t]) =>
      identityStatements(t as Template)
        .filter(({ statement }) =>
          asArray(statement.Action).some(
            (a) => a.startsWith('cognito-idp:') && a !== 'cognito-idp:AdminGetUser',
          ),
        )
        .map(({ statement }) => ({ stack, statement })),
    );
    // The api role, and the WP-810b reconcile role with setEnabled's three actions only.
    expect(found.map((f) => f.stack)).toEqual(['api', 'api']);
    const managing = found.filter(({ statement }) =>
      asArray(statement.Action).some((a) => /(Create|Delete)IdentityProvider$/.test(a)),
    );
    expect(managing.map(({ statement }) => statement)).toEqual(withAction('api', 'cognito-idp:'));
    const [statement] = withAction('api', 'cognito-idp:');
    expect(asArray(statement?.Action).sort()).toEqual(
      [
        'CreateIdentityProvider',
        'DeleteIdentityProvider',
        'DescribeIdentityProvider',
        'DescribeUserPoolClient',
        'UpdateIdentityProvider',
        'UpdateUserPoolClient',
      ].map((a) => `cognito-idp:${a}`),
    );
    // The pool's ARN, imported from the auth stack: one resource, no wildcard.
    const poolArn = asArray(statement?.Resource);
    expect(poolArn).toHaveLength(1);
    expect(json(poolArn)).toMatch(/UserPool.*Arn/);
    expect(json(poolArn)).not.toContain('*');
    expect(withAction('inbound-http', 'cognito-idp:')).toEqual([]);
    expect(withAction('import', 'cognito-idp:')).toEqual([]);
    expect(json(variables('api').SPUR_COGNITO_USER_POOL_ID)).toMatch(/UserPool/);
    expect(json(variables('api').SPUR_COGNITO_CONSOLE_CLIENT_ID)).toMatch(/ConsoleClient/);
  });

  it('REQ-SEC-011 channel secrets: api reads and writes under spur/<env>/channels/, inbound-http only reads', () => {
    const channelActions = (name: string) =>
      withAction(name, 'secretsmanager:')
        .filter((s) => json(s.Resource).includes(`spur/${env}/channels/*`))
        .flatMap((s) => asArray(s.Action))
        .sort();
    expect(channelActions('api')).toEqual([
      'secretsmanager:CreateSecret',
      'secretsmanager:GetSecretValue',
      'secretsmanager:PutSecretValue',
    ]);
    expect(channelActions('inbound-http')).toEqual(['secretsmanager:GetSecretValue']);
  });

  it('WP-713 AC10 Q-806 alert webhook secrets: api only writes under spur/<env>/alerts/, inbound-http has nothing there', () => {
    const alertStatements = (name: string) =>
      withAction(name, 'secretsmanager:').filter((s) => json(s.Resource).includes('/alerts/'));
    const api = alertStatements('api');
    expect(api.map((s) => asArray(s.Action).sort())).toEqual([
      [
        'secretsmanager:CreateSecret',
        'secretsmanager:DeleteSecret',
        'secretsmanager:PutSecretValue',
      ],
    ]);
    const resources = asArray(api[0]?.Resource).map(json);
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatch(new RegExp(`:secret:spur/${env}/alerts/\\*"`));
    // Exactly one wildcard, at the end of the alert prefix.
    expect(resources[0]?.split('*')).toHaveLength(2);
    expect(alertStatements('inbound-http')).toEqual([]);
  });

  it('WP-811 WP-813 CR-092 REQ-SEC-011 webhook secrets: only api writes, only under spur/<env>/webhooks/', () => {
    const webhookStatements = (name: string) =>
      withAction(name, 'secretsmanager:').filter((s) => json(s.Resource).includes('/webhooks/'));
    const api = webhookStatements('api');
    expect(api.map((s) => asArray(s.Action).sort())).toEqual([
      [
        'secretsmanager:CreateSecret',
        'secretsmanager:DeleteSecret',
        'secretsmanager:GetSecretValue',
        'secretsmanager:PutSecretValue',
      ],
    ]);
    const resources = asArray(api[0]?.Resource).map(json);
    expect(resources).toHaveLength(1);
    // Literal: this account and region, the webhook prefix, one wildcard at its end.
    const arn = `:secretsmanager:${config.region}:${DUMMY_ACCOUNTS[env]}:secret:spur/${env}/webhooks/*`;
    expect(resources[0]).toBe(json({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, arn]] }));
    expect(webhookStatements('inbound-http')).toEqual([]);
    for (const [stack, t] of Object.entries(synthEnvironment(env).templates)) {
      const users = identityStatements(t as Template).filter(({ statement }) =>
        json(statement.Resource).includes(`spur/${env}/webhooks/`),
      );
      // WP-813 deliverable 6: job-webhook reads there too (workers.test.ts AC9).
      const expected = stack === 'api' || stack === 'workers' ? 1 : 0;
      expect({ stack, count: users.length }).toEqual({ stack, count: expected });
    }
  });

  it('WP-802 CR-088 WP-811 REQ-SEC-011 only the api role may delete secrets, only under its alert and webhook prefixes', () => {
    const deletes = (action: string) =>
      action === 'secretsmanager:DeleteSecret' ||
      action === '*' ||
      (action.startsWith('secretsmanager:') && action.includes('*'));
    const found = Object.entries(synthEnvironment(env).templates).flatMap(([stack, t]) =>
      identityStatements(t as Template)
        .filter(({ statement }) => statement.Effect === 'Allow')
        .filter(({ statement }) => asArray(statement.Action).some(deletes))
        .map((entry) => ({ stack, ...entry })),
    );
    // The api role's alert statement (WP-802) and its webhook statement (WP-811), nothing else.
    expect(found).toHaveLength(2);
    const prefixes = found.map((only) => {
      expect(only.stack).toBe('api');
      const policy = template().findResources('AWS::IAM::Policy')[only.id] as Resource;
      expect(asArray(policy.Properties.Roles as unknown[]).map(json)).toEqual([
        json({ Ref: roleId('api') }),
      ]);
      expect(asArray(only.statement.Action)).toContain('secretsmanager:DeleteSecret');
      const resources = asArray(only.statement.Resource).map(json);
      expect(resources).toHaveLength(1);
      expect(resources[0]?.split('*')).toHaveLength(2);
      return /:secret:spur\/[a-z]+\/([a-z]+)\/\*"/.exec(resources[0] ?? '')?.[1];
    });
    expect(prefixes.sort()).toEqual(['alerts', 'webhooks']);
    expect(
      withAction('inbound-http', 'secretsmanager:').flatMap((s) => asArray(s.Action)),
    ).not.toContain('secretsmanager:DeleteSecret');
  });

  it('REQ-ARC-004 AC4 SPUR_EGRESS_ADDRESSES lists exactly the NAT Elastic IPs of the network stack', () => {
    const value = variables('api').SPUR_EGRESS_ADDRESSES as { 'Fn::Join': [string, unknown[]] };
    expect(value['Fn::Join'][0]).toBe(',');
    const parts = value['Fn::Join'][1].map(json);
    expect(parts).toHaveLength(config.availabilityZones.length);
    const eips = resources(synthEnvironment(env).templates.network, 'AWS::EC2::EIP').map(
      ([id]) => id,
    );
    expect(eips).toHaveLength(config.availabilityZones.length);
    for (const [i, part] of parts.entries()) {
      expect(part).toContain(`spur-${env}-network`);
      expect(part).toContain(eips[i] as string);
    }
  });

  it('REQ-ARC-002 AC3 the api environment satisfies awsAdapterEnvSchema and adds the API variables', () => {
    const vars = variables('api');
    const rendered = Object.fromEntries(
      Object.entries(vars).map(([key, value]) => [
        key,
        typeof value === 'string'
          ? value
          : key.endsWith('_ARN') || key.endsWith('_KMS_KEY_ID')
            ? 'arn:aws:service:us-east-1:111111111111:stand-in'
            : key.endsWith('_URL') || key === 'SPUR_OIDC_ISSUER'
              ? 'https://stand-in.example/q'
              : 'stand-in-name',
      ]),
    );
    expect(awsAdapterEnvSchema.safeParse(rendered).error?.issues ?? []).toEqual([]);
    expect(rendered).toMatchObject({
      SPUR_RUNTIME: 'aws',
      SPUR_ENV: 'production',
      SPUR_PERSISTED_DOCUMENTS: persistedDocumentsFor(env),
    });
    // WP-603b: from the user pool (auth.test.ts follows the references).
    expect(json(vars.SPUR_OIDC_ISSUER)).toContain(`spur-${env}-auth:`);
    expect(json(vars.SPUR_OIDC_AUDIENCE)).toContain(`spur-${env}-auth:`);
    expect(json(vars.SPUR_CHANNEL_TEST_FUNCTION)).toMatch(/ChannelTest/);
    expect(variables('inbound-http').SPUR_CHANNEL_TEST_FUNCTION).toBeUndefined();
  });

  it("WP-607 AC5 WP-608c AC9 Q-867 REQ-API-006 the api trusts the web and CLI manifests, plus the holdout runner's outside prod only", () => {
    const listed = String(variables('api').SPUR_PERSISTED_DOCUMENTS).split(',');
    const webAndCli = ['/var/task/persisted/web.json', '/var/task/persisted/cli.json'];
    expect(listed).toEqual(
      env === 'prod' ? webAndCli : [...webAndCli, '/var/task/persisted/holdout-runner.json'],
    );
    // The constant every environment shares stays the prod value.
    expect(AWS_PERSISTED_DOCUMENTS).toBe(webAndCli.join(','));
    expect(variables('inbound-http').SPUR_PERSISTED_DOCUMENTS).toBeUndefined();
  });

  it("WP-608c AC9 Q-867 the runner's manifest is bundled into the api outside prod only, and every manifest exists", () => {
    const files = apiEntryFor(env).files.map((f) => f.from);
    expect(files).toContain('apps/web/src/gql/persisted-documents.json');
    expect(files).toContain('apps/cli/persisted-documents.json');
    expect(files.includes(HOLDOUT_RUNNER_DOCUMENTS.from)).toBe(env !== 'prod');
    expect(HOLDOUT_RUNNER_DOCUMENTS).toEqual({
      from: 'tools/holdout-runner/persisted-documents.json',
      to: 'persisted/holdout-runner.json',
    });
    // Each listed path is a copied file, so the API finds it at /var/task.
    const copied = new Set(apiEntryFor(env).files.map((f) => `/var/task/${f.to}`));
    for (const path of persistedDocumentsFor(env).split(',')) expect(copied.has(path)).toBe(true);
    expect(existsSync(join(REPO_ROOT, HOLDOUT_RUNNER_DOCUMENTS.from))).toBe(true);
  });

  it("WP-608c AC9 Q-867 the synthesized api function is built from the entry that bundles the runner's manifest outside prod only", () => {
    const apiEntries = synthEnvironment(env).entries.filter(
      (e) => e.path === 'apps/api/src/lambda.ts',
    );
    expect(apiEntries).toHaveLength(1);
    const copied = (apiEntries[0]?.files ?? []).map((f) => `/var/task/${f.to}`);
    expect(copied.includes('/var/task/persisted/holdout-runner.json')).toBe(env !== 'prod');
    // Every manifest the function's environment lists is copied into its bundle.
    for (const path of String(variables('api').SPUR_PERSISTED_DOCUMENTS).split(',')) {
      expect(copied).toContain(path);
    }
  });

  const invokes = (name: string) =>
    withAction(name, 'lambda:').flatMap((s) => {
      expect(s.Action).toBe('lambda:InvokeFunction');
      return asArray(s.Resource).map(json);
    });

  it('Q-725 Q-726 WP-720 the api role may invoke the connection test and import functions only', () => {
    expect(invokes('api')).toEqual([
      expect.stringMatching(/ChannelTest/),
      expect.stringMatching(/Import/),
    ]);
    expect(invokes('inbound-http')).toEqual([]);
    expect(invokes('import')).toEqual([]);
  });

  it('WP-720 AC5 REQ-SEC-011 section 4 the import function sits in the application subnets, reaches RDS Proxy, and only the api role may invoke it', () => {
    const vpc = fn('import')[1].Properties.VpcConfig as {
      SubnetIds: unknown[];
      SecurityGroupIds: unknown[];
    };
    expect(vpc.SubnetIds).toHaveLength(config.availabilityZones.length);
    for (const subnet of vpc.SubnetIds) expect(json(subnet)).toMatch(/applicationSubnet/);
    expect(json(vpc.SecurityGroupIds)).toContain('ApiSecurityGroup');
    expect(json(vpc.SecurityGroupIds)).not.toMatch(/Channel|Migrate|Database/);
    // The API's database access: the application secret and RDS Proxy, never the cluster.
    const vars = variables('import');
    for (const key of ['SPUR_DATABASE_SECRET_ARN', 'SPUR_DATABASE_HOST', 'SPUR_DATABASE_CA_FILE']) {
      expect(vars[key]).toEqual(variables('api')[key]);
    }
    expect(json(vars.SPUR_DATABASE_HOST)).toMatch(/Proxy/);
    const reads = withAction('import', 'secretsmanager:').flatMap((s) => asArray(s.Resource));
    expect(reads.map(json)).toEqual([expect.stringMatching(/AppSecret/)]);
    // The payload bucket: the staged upload is read under `t/`.
    expect(json(withAction('import', 's3:'))).toMatch(/s3:GetObject/);
    // The api invokes it asynchronously by name; no other role of any stack may, and no
    // resource policy opens it to another principal.
    expect(json(variables('api').SPUR_IMPORT_FUNCTION)).toMatch(/Import/);
    const [importId] = fn('import');
    const apiRole = roleId('api');
    for (const t of Object.values(synthEnvironment(env).templates)) {
      for (const [, policy] of resources(t, 'AWS::IAM::Policy')) {
        const document = policy.Properties.PolicyDocument as { Statement: PolicyStatementJson[] };
        for (const statement of document.Statement) {
          if (!json(statement.Resource).includes(`"${importId}"`)) continue;
          if (!asArray(statement.Action).some((a) => a.startsWith('lambda:'))) continue;
          expect(json(policy.Properties.Roles)).toBe(json([{ Ref: apiRole }]));
        }
      }
      expect(
        resources(t, 'AWS::Lambda::Permission').filter(([, p]) =>
          json(p.Properties.FunctionName).includes(importId),
        ),
      ).toEqual([]);
    }
    const [, invokeConfig] = resources(template(), 'AWS::Lambda::EventInvokeConfig')[0] ?? [];
    expect(invokeConfig?.Properties).toMatchObject({ MaximumRetryAttempts: 0 });
    // Not behind API Gateway, so not bound by its 30 s (Q-750).
    expect(Number(fn('import')[1].Properties.Timeout)).toBe(config.functions.import.timeoutSeconds);
  });

  it('WP-810b AC7 REQ-SEC-011 the reconcile role: three Cognito actions on the pool, the application secret, nothing else', () => {
    const all = statements('provider-reconcile');
    const cognito = withAction('provider-reconcile', 'cognito-idp:');
    expect(cognito).toHaveLength(1);
    expect(asArray(cognito[0]?.Action).sort()).toEqual([
      'cognito-idp:DescribeIdentityProvider',
      'cognito-idp:DescribeUserPoolClient',
      'cognito-idp:UpdateUserPoolClient',
    ]);
    const pool = asArray(cognito[0]?.Resource);
    expect(pool).toHaveLength(1);
    expect(json(pool)).toMatch(/UserPool.*Arn/);
    expect(json(pool)).not.toContain('*');
    const secrets = withAction('provider-reconcile', 'secretsmanager:');
    expect(secrets.flatMap((s) => asArray(s.Action))).toEqual(['secretsmanager:GetSecretValue']);
    expect(secrets.flatMap((s) => asArray(s.Resource)).map(json)).toEqual([
      expect.stringMatching(/AppSecret/),
    ]);
    // Beyond those: its own logs, VPC access, tracing, and KMS Decrypt through Secrets Manager.
    const actions = new Set(all.flatMap((s) => asArray(s.Action)));
    for (const action of actions) {
      expect(action).toMatch(/^(cognito-idp|secretsmanager|logs|ec2|xray|kms):/);
    }
    expect([...actions].filter((a) => a.startsWith('kms:'))).toEqual(['kms:Decrypt']);
    for (const prefix of ['sqs:', 'dynamodb:', 's3:', 'es:', 'scheduler:', 'lambda:', 'iam:']) {
      expect(withAction('provider-reconcile', prefix)).toEqual([]);
    }
    expect(json(withAction('provider-reconcile', 'kms:'))).toContain('secretsmanager.');
    expect(json(all)).not.toMatch(/OwnerSecret|db\/owner/);
    // The API's database access and the console client, nothing of the adapter set.
    const vars = variables('provider-reconcile');
    for (const key of ['SPUR_DATABASE_SECRET_ARN', 'SPUR_DATABASE_HOST', 'SPUR_DATABASE_CA_FILE']) {
      expect(vars[key]).toEqual(variables('api')[key]);
    }
    expect(vars.SPUR_COGNITO_USER_POOL_ID).toEqual(variables('api').SPUR_COGNITO_USER_POOL_ID);
    expect(vars.SPUR_COGNITO_CONSOLE_CLIENT_ID).toEqual(
      variables('api').SPUR_COGNITO_CONSOLE_CLIENT_ID,
    );
    expect(vars.SPUR_AUTH_STACK_NAME).toBe(`spur-${env}-auth`);
    expect(vars.SPUR_SQS_INGEST_URL).toBeUndefined();
    expect(vars.SPUR_DYNAMODB_TABLE).toBeUndefined();
  });

  it('WP-810b AC7 the reconcile scheduler role may invoke only the reconcile function, for schedules of its group', () => {
    const roles = resources(template(), 'AWS::IAM::Role').filter(
      ([, r]) => r.Properties.RoleName === `spur-${env}-provider-reconcile-scheduler`,
    );
    expect(roles).toHaveLength(1);
    const [roleLogicalId, role] = roles[0] as [string, Resource];
    const trust = json(role.Properties.AssumeRolePolicyDocument);
    expect(trust).toContain('scheduler.amazonaws.com');
    // WP-855 AC1: Scheduler sends the schedule group's ARN, never the schedule's.
    expect(trust).toContain(':schedule-group/default"');
    expect(trust).not.toContain(':schedule/');
    expect(trust).toContain('aws:SourceAccount');
    const policies = resources(template(), 'AWS::IAM::Policy').filter(([, p]) =>
      json(p.Properties.Roles).includes(`"${roleLogicalId}"`),
    );
    const granted = policies.flatMap(
      ([, p]) => (p.Properties.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement,
    );
    const [fnId] = fn('provider-reconcile');
    expect(granted).toEqual([
      {
        Effect: 'Allow',
        Action: 'lambda:InvokeFunction',
        Resource: { 'Fn::GetAtt': [fnId, 'Arn'] },
      },
    ]);
  });

  it('WP-810b AC9 SPEC-Q-1085 the auth-stack rule: CloudFormation status changes of the auth stack only, two statuses, to the function', () => {
    const rules = resources(template(), 'AWS::Events::Rule').filter(
      ([, r]) => r.Properties.Name === `spur-${env}-auth-stack-updated`,
    );
    expect(rules).toHaveLength(1);
    const rule = (rules[0] as [string, Resource])[1].Properties;
    const pattern = rule.EventPattern as {
      source: string[];
      'detail-type': string[];
      detail: { 'stack-id': { prefix: unknown }[]; 'status-details': { status: string[] } };
    };
    expect(pattern.source).toEqual(['aws.cloudformation']);
    expect(pattern['detail-type']).toEqual(['CloudFormation Stack Status Change']);
    expect(pattern.detail['status-details'].status.sort()).toEqual([
      'UPDATE_COMPLETE',
      'UPDATE_ROLLBACK_COMPLETE',
    ]);
    const stack = pattern.detail['stack-id'];
    expect(stack).toHaveLength(1);
    expect(json(stack[0]?.prefix)).toContain(`:stack/spur-${env}-auth/`);
    expect(json(stack[0]?.prefix)).not.toContain('*');
    const [fnId] = fn('provider-reconcile');
    const targets = rule.Targets as { Arn: unknown; RetryPolicy?: Record<string, number> }[];
    expect(targets).toHaveLength(1);
    expect(targets[0]?.Arn).toEqual({ 'Fn::GetAtt': [fnId, 'Arn'] });
    expect(targets[0]?.RetryPolicy?.MaximumRetryAttempts).toBeGreaterThan(0);
    // Only EventBridge, from this rule, may invoke it by resource policy.
    const permissions = resources(template(), 'AWS::Lambda::Permission').filter(([, p]) =>
      json(p.Properties.FunctionName).includes(fnId),
    );
    expect(permissions.map(([, p]) => p.Properties.Principal)).toEqual(['events.amazonaws.com']);
    expect(json(permissions[0]?.[1].Properties.SourceArn)).toContain(
      (rules[0] as [string, Resource])[0],
    );
  });

  it('WP-810b AC9 SPEC-Q-1083 the backstop schedule runs every 15 minutes and targets the function; it is bundled', () => {
    const schedules = resources(template(), 'AWS::Scheduler::Schedule').filter(
      ([, r]) => r.Properties.Name === `spur-${env}-identity-provider-reconcile`,
    );
    expect(schedules).toHaveLength(1);
    const schedule = (schedules[0] as [string, Resource])[1].Properties;
    expect(schedule.ScheduleExpression).toBe('rate(15 minutes)');
    expect(schedule.GroupName).toBeUndefined();
    const [fnId] = fn('provider-reconcile');
    const target = schedule.Target as { Arn: unknown; RoleArn: unknown; Input: string };
    expect(target.Arn).toEqual({ 'Fn::GetAtt': [fnId, 'Arn'] });
    expect(json(target.RoleArn)).toContain('ProviderReconcileSchedulerRole');
    expect(JSON.parse(target.Input)).toEqual(PROVIDER_RECONCILE_SCHEDULE_INPUT);
    // The esbuild guard bundles it; it runs in the API's subnets, five minutes at most.
    expect(BUNDLED_ENTRIES['provider-reconcile']?.path).toBe(
      'apps/api/src/provider-reconcile-lambda.ts',
    );
    expect(Number(fn('provider-reconcile')[1].Properties.Timeout)).toBe(300);
    expect(fn('provider-reconcile')[1].Properties.ReservedConcurrentExecutions).toBeUndefined();
    const vpc = fn('provider-reconcile')[1].Properties.VpcConfig as { SubnetIds: unknown[] };
    for (const subnet of vpc.SubnetIds) expect(json(subnet)).toMatch(/applicationSubnet/);
  });

  it('REQ-SEC-011 Q-289 AC9 the api role manages schedules only in the poll group and passes only the scheduler role', () => {
    const scheduler = withAction('api', 'scheduler:');
    expect(scheduler).toHaveLength(1);
    expect(asArray(scheduler[0]?.Action).sort()).toEqual([
      'scheduler:CreateSchedule',
      'scheduler:DeleteSchedule',
      'scheduler:UpdateSchedule',
    ]);
    const resource = json(scheduler[0]?.Resource);
    expect(resource).toContain(`:schedule/spur-${env}-polls/*`);
    expect(resource.split('*')).toHaveLength(2);
    const pass = withAction('api', 'iam:');
    expect(pass).toEqual([
      expect.objectContaining({
        Action: 'iam:PassRole',
        Condition: { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } },
      }),
    ]);
    expect(json(pass[0]?.Resource)).toMatch(new RegExp(`spur-${env}-workers.*PollSchedulerRole`));
    expect(withAction('inbound-http', 'scheduler:')).toEqual([]);
    expect(withAction('inbound-http', 'iam:')).toEqual([]);
  });

  it('REQ-SEC-011 each role may send only to the queues it uses', () => {
    const targets = (name: string) =>
      withAction(name, 'sqs:')
        .filter((s) => asArray(s.Action).includes('sqs:SendMessage'))
        .map((s) => json(s.Resource).match(/(Ingest|Process|Flush|Deliver|Webhook)Queue/)?.[1])
        .sort();
    // WP-813: `sendTestWebhook` queues to `webhook`.
    expect(targets('api')).toEqual(['Deliver', 'Ingest', 'Process', 'Webhook']);
    expect(targets('inbound-http')).toEqual(['Process']);
  });

  it('REQ-SEC-011 KMS: only Decrypt and GenerateDataKey on the environment key, through the services each role uses', () => {
    const expected = {
      api: {
        decrypt: ['dynamodb', 's3', 'secretsmanager', 'sqs'],
        generate: ['s3', 'secretsmanager', 'sqs'],
      },
      'inbound-http': {
        decrypt: ['dynamodb', 's3', 'secretsmanager', 'sqs'],
        generate: ['s3', 'sqs'],
      },
    };
    for (const [name, use] of Object.entries(expected)) {
      const kms = withAction(name, 'kms:');
      const services = (action: string) =>
        kms
          .filter((s) => asArray(s.Action).includes(action))
          .flatMap((s) => {
            expect(s.Resource).toEqual({
              'Fn::ImportValue': expect.stringMatching(new RegExp(`^spur-${env}-keys:`)),
            });
            const via = (s.Condition as { StringEquals: { 'kms:ViaService': string[] } })
              .StringEquals['kms:ViaService'];
            return asArray(via).map((v) => v.replace(`.${config.region}.amazonaws.com`, ''));
          })
          .sort();
      for (const s of kms) {
        for (const action of asArray(s.Action)) {
          expect(['kms:Decrypt', 'kms:GenerateDataKey']).toContain(action);
        }
      }
      expect({
        name,
        decrypt: services('kms:Decrypt'),
        generate: services('kms:GenerateDataKey'),
      }).toEqual({
        name,
        ...use,
      });
    }
  });

  it('REQ-SRCH-001 REQ-SEC-011 the api role may only query the search domain (GET, HEAD, POST on _search); inbound-http not at all', () => {
    const es = withAction('api', 'es:');
    expect(es).toHaveLength(1);
    expect(asArray(es[0]?.Action).sort()).toEqual([
      'es:ESHttpGet',
      'es:ESHttpHead',
      'es:ESHttpPost',
    ]);
    const roleResources = asArray(es[0]?.Resource).map(json);
    expect(roleResources).toHaveLength(1);
    expect(roleResources[0]).toContain(`spur-${env}-search:`);
    expect(roleResources[0]).toContain('"/*/_search"');
    expect(withAction('inbound-http', 'es:')).toEqual([]);
    // The domain's resource policy: the api role's statement is read-only on _search too.
    const domain = Object.values(
      synthEnvironment(env).templates.search.findResources('AWS::OpenSearchService::Domain'),
    )[0] as Resource;
    const policy = domain.Properties.AccessPolicies as { Statement: PolicyStatementJson[] };
    const apiStatements = policy.Statement.filter((st) =>
      json((st as { Principal?: unknown }).Principal).includes(`:role/spur-${env}-api"`),
    );
    expect(apiStatements).toHaveLength(1);
    expect(asArray(apiStatements[0]?.Action).sort()).toEqual([
      'es:ESHttpGet',
      'es:ESHttpHead',
      'es:ESHttpPost',
    ]);
    expect(json(apiStatements[0]?.Resource)).toMatch(
      new RegExp(`domain/spur-${env}-search/\\*/_search"`),
    );
    expect(json(policy)).not.toContain(`:role/spur-${env}-inbound-http`);
  });

  it('REQ-SEC-011 the table: api adds Scan (counter lists, SPEC-Q-024); objects under t/ only', () => {
    const table = (name: string) =>
      withAction(name, 'dynamodb:')
        .filter((s) => !json(s.Resource).includes('/index/'))
        .flatMap((s) => asArray(s.Action));
    expect(table('api')).toContain('dynamodb:Scan');
    expect(table('inbound-http')).not.toContain('dynamodb:Scan');
    for (const name of ['api', 'inbound-http']) {
      for (const s of withAction(name, 's3:')) expect(json(s.Resource)).toMatch(/\/t\/\*"/);
    }
  });

  it('REQ-SEC-011 AC10 no Resource "*" beyond the allow-list helper', () => {
    expect(wildcardResourceViolations(template())).toEqual([]);
    expect(
      wildcardActions(template()).every((a) => a.startsWith('ec2:') || a.startsWith('xray:Put')),
    ).toBe(true);
  });

  it('NFR-11 provisioned concurrency for api is off by default', () => {
    expect(config.functions.api.provisionedConcurrency).toBe(0);
    template().resourceCountIs('AWS::Lambda::Alias', 0);
  });

  it('Q-693 API Gateway waits at most 30 s: both functions time out sooner', () => {
    for (const name of ['api', 'inbound-http']) {
      expect(Number(fn(name)[1].Properties.Timeout)).toBeLessThanOrEqual(29);
    }
  });
});

describe('NFR-11 provisioned concurrency for api', () => {
  it('NFR-11 a configured value routes API Gateway to an alias with that provisioned concurrency', () => {
    const base = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
    const config = parseEnvironmentConfig({
      ...base,
      functions: { ...base.functions, api: { ...base.functions.api, provisionedConcurrency: 3 } },
    });
    const outdir = mkdtempSync(join(tmpdir(), 'b602b-synth-'));
    onTestFinished(() => rmSync(outdir, { recursive: true, force: true }));
    const app = new App({ outdir, context: { ...SPUR_APP_CONTEXT } });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    const t = Template.fromStack(stacks.api);
    const [aliasId, alias] = resources(t, 'AWS::Lambda::Alias')[0] as [string, Resource];
    expect(alias.Properties.ProvisionedConcurrencyConfig).toEqual({
      ProvisionedConcurrentExecutions: 3,
    });
    const apiRoutes = resources(t, 'AWS::ApiGatewayV2::Integration').filter(([, i]) =>
      json(i.Properties.IntegrationUri).includes(aliasId),
    );
    expect(apiRoutes).toHaveLength(1);
  });

  it('NFR-11 a negative value or an api timeout over 29 s fails naming the field', () => {
    const base = loadEnvironmentConfig('test');
    for (const [api, field] of [
      [{ ...base.functions.api, provisionedConcurrency: -1 }, 'functions.api'],
      [{ ...base.functions.api, timeoutSeconds: 30 }, 'functions.api'],
    ] as const) {
      expect(() =>
        parseEnvironmentConfig({ ...base, functions: { ...base.functions, api } }),
      ).toThrow(new RegExp(field.replace('.', '\\.')));
    }
  });
});

describe('REQ-SEC-011 SearchStack.grantSearch is read-only', () => {
  /** A probe role granted with `grant`, and its es statement. */
  const grantedWith = (grant: 'grantSearch' | 'grantReadWrite') => {
    const outdir = mkdtempSync(join(tmpdir(), 'b602b-search-'));
    onTestFinished(() => rmSync(outdir, { recursive: true, force: true }));
    const app = new App({ outdir, context: { ...SPUR_APP_CONTEXT } });
    const config = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    stacks.search[grant](stacks.api.inboundHttp.role);
    return identityStatements(Template.fromStack(stacks.api))
      .map((s) => s.statement)
      .filter((s) => json(s.Action).includes('es:'));
  };
  const readOnly = (statements: PolicyStatementJson[]) =>
    statements.every(
      (s) =>
        asArray(s.Action).every((a) =>
          ['es:ESHttpGet', 'es:ESHttpHead', 'es:ESHttpPost'].includes(a),
        ) && asArray(s.Resource).every((r) => json(r).includes('"/*/_search"')),
    );

  it('REQ-SEC-011 grantSearch gives GET, HEAD and POST on _search only', () => {
    const statements = grantedWith('grantSearch');
    expect(statements.length).toBeGreaterThan(0);
    expect(readOnly(statements)).toBe(true);
  });

  it('REQ-SEC-011 the same check fails for grantReadWrite (PUT, DELETE and _bulk allowed)', () => {
    expect(readOnly(grantedWith('grantReadWrite'))).toBe(false);
  });
});
