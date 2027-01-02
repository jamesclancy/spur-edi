import { awsAdapterEnvSchema } from '@spur/adapters-aws';
import { App, Aspects, CfnResource, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import {
  FunctionEnvironmentGuard,
  forbiddenEnvironmentVariable,
} from '../src/constructs/spur-function.ts';
import { JOB_QUEUES } from '../src/stacks/workers-stack.ts';
import {
  identityStatements,
  type PolicyStatementJson,
  WILDCARD_RESOURCE_ALLOW_LIST,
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

const FUNCTION_NAMES = [
  'poll-channel',
  'job-process',
  'job-flush',
  'job-deliver',
  'housekeeping',
  'indexer',
  'channel-test',
  'job-webhook',
] as const;

/** The queue each consumer reads, by function name. */
const CONSUMERS = {
  ingest: 'poll-channel',
  process: 'job-process',
  flush: 'job-flush',
  deliver: 'job-deliver',
} as const;

const json = (value: unknown): string => JSON.stringify(value);

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function resources(template: Template, type: string): [string, Resource][] {
  return Object.entries(template.findResources(type) as Record<string, Resource>);
}

function functionsOf(template: Template, env: string): Record<string, [string, Resource]> {
  const out: Record<string, [string, Resource]> = {};
  for (const [id, fn] of resources(template, 'AWS::Lambda::Function')) {
    out[String(fn.Properties.FunctionName).replace(`spur-${env}-`, '')] = [id, fn];
  }
  return out;
}

function queueId(template: Template, name: string): string {
  const found = resources(template, 'AWS::SQS::Queue').find(
    ([, q]) => q.Properties.QueueName === name,
  );
  if (found === undefined) throw new Error(`no queue ${name}`);
  return found[0];
}

function roleIdOf(fn: Resource): string {
  return (fn.Properties.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0];
}

/** The statements of the inline policies attached to one role. */
function roleStatements(template: Template, roleId: string): PolicyStatementJson[] {
  return resources(template, 'AWS::IAM::Policy')
    .filter(([, p]) => JSON.stringify(p.Properties.Roles).includes(`"${roleId}"`))
    .flatMap(
      ([, p]) => (p.Properties.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement,
    );
}

/**
 * A stand-in for a deploy-time value (a reference, attribute or import) when parsing a
 * synthesized environment, chosen by the variable's name. Literal values are parsed as they are.
 */
function standIn(name: string, inJoin: boolean): string {
  if (name.endsWith('_ARN') || name.endsWith('_KMS_KEY_ID')) {
    return 'arn:aws:service:us-east-1:111111111111:stand-in';
  }
  if (name.endsWith('_URL')) return inJoin ? 'stand-in.example' : 'https://stand-in.example/q';
  return 'stand-in-name';
}

function render(name: string, value: unknown, inJoin = false): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join !== undefined) return join[1].map((part) => render(name, part, true)).join(join[0]);
  return standIn(name, inJoin);
}

describe.each(ENVIRONMENT_NAMES)('workers stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.workers;
  const fn = (name: string) => {
    const found = functionsOf(template(), env)[name];
    if (found === undefined) throw new Error(`no function ${name}`);
    return found[1];
  };

  it('section 4 AC1 four job queues, encrypted with the environment key, each with a DLQ at maxReceiveCount 5', () => {
    const t = template();
    for (const name of JOB_QUEUES) {
      const [, queue] = resources(t, 'AWS::SQS::Queue').find(
        ([, q]) => q.Properties.QueueName === `spur-${env}-${name}`,
      ) as [string, Resource];
      expect(JSON.stringify(queue.Properties.KmsMasterKeyId)).toContain(`spur-${env}-keys`);
      const redrive = queue.Properties.RedrivePolicy as Record<string, unknown>;
      // Section 4 fixes the literal value.
      expect(redrive.maxReceiveCount).toBe(5);
      const dlqId = queueId(t, `spur-${env}-${name}-dlq`);
      expect(redrive.deadLetterTargetArn).toEqual({ 'Fn::GetAtt': [dlqId, 'Arn'] });
      const dlq = t.toJSON().Resources[dlqId] as Resource;
      expect(dlq.Properties.MessageRetentionPeriod).toBe(14 * 24 * 3600);
      expect(JSON.stringify(dlq.Properties.KmsMasterKeyId)).toContain(`spur-${env}-keys`);
    }
  });

  it('section 4 NFR-09 AC2 each queue is consumed with batch size 10 and ReportBatchItemFailures', () => {
    const t = template();
    const mappings = resources(t, 'AWS::Lambda::EventSourceMapping');
    for (const [queue, consumer] of Object.entries(CONSUMERS)) {
      const qid = queueId(t, `spur-${env}-${queue}`);
      const [fid] = functionsOf(t, env)[consumer] as [string, Resource];
      const own = mappings.filter(
        ([, m]) =>
          JSON.stringify(m.Properties.EventSourceArn) ===
          JSON.stringify({ 'Fn::GetAtt': [qid, 'Arn'] }),
      );
      expect(own).toHaveLength(1);
      const mapping = (own[0] as [string, Resource])[1];
      expect(mapping.Properties).toMatchObject({
        BatchSize: 10,
        FunctionResponseTypes: ['ReportBatchItemFailures'],
        FunctionName: { Ref: fid },
      });
    }
  });

  it('section 4 CR-038 Q-691 Q-701 AC3 poll-channel and job-deliver in the channel subnets with reserved concurrency; the rest outside the VPC', () => {
    for (const [name, reserved] of [
      ['poll-channel', config.functions.pollChannel.reservedConcurrency],
      ['job-deliver', config.functions.deliver.reservedConcurrency],
    ] as const) {
      const props = fn(name).Properties;
      expect(props.ReservedConcurrentExecutions).toBe(reserved);
      const vpc = props.VpcConfig as { SubnetIds: unknown[]; SecurityGroupIds: unknown[] };
      expect(vpc.SubnetIds).toHaveLength(config.availabilityZones.length);
      for (const subnet of vpc.SubnetIds) expect(JSON.stringify(subnet)).toMatch(/channelSubnet/);
      expect(JSON.stringify(vpc.SecurityGroupIds)).toContain('ChannelSecurityGroup');
      // Pollers never exceed the reserved concurrency, so throttles cannot push messages to the DLQ.
      const [fid] = functionsOf(template(), env)[name] as [string, Resource];
      const [, mapping] = resources(template(), 'AWS::Lambda::EventSourceMapping').find(
        ([, m]) => JSON.stringify(m.Properties.FunctionName) === JSON.stringify({ Ref: fid }),
      ) as [string, Resource];
      const scaling = mapping.Properties.ScalingConfig as { MaximumConcurrency: number };
      expect(scaling.MaximumConcurrency).toBeGreaterThanOrEqual(2);
      expect(scaling.MaximumConcurrency).toBeLessThanOrEqual(reserved);
      expect(scaling.MaximumConcurrency).toBe(Math.min(reserved, 1000));
    }
    for (const name of ['job-process', 'job-flush', 'housekeeping', 'indexer']) {
      expect(fn(name).Properties.VpcConfig).toBeUndefined();
    }
  });

  it('REQ-SEC-011 AC4 every function is nodejs24.x on arm64 with its own fixed-name role', () => {
    const t = template();
    const functions = functionsOf(t, env);
    expect(Object.keys(functions).sort()).toEqual([...FUNCTION_NAMES].sort());
    const roles = new Set<string>();
    for (const [name, [, f]] of Object.entries(functions)) {
      expect(f.Properties.Runtime).toBe(Runtime.NODEJS_24_X.name);
      expect(f.Properties.Architectures).toEqual(['arm64']);
      const roleId = roleIdOf(f);
      roles.add(roleId);
      const role = t.toJSON().Resources[roleId] as Resource;
      expect(role.Properties.RoleName).toBe(`spur-${env}-${name}`);
      expect(role.Properties.ManagedPolicyArns).toBeUndefined();
    }
    expect(roles.size).toBe(FUNCTION_NAMES.length);
  });

  it('REQ-SEC-011 AC5 no Resource "*" except the allow-listed actions AWS requires', () => {
    expect(wildcardResourceViolations(template())).toEqual([]);
    // The allow-listed actions this stack uses: Streams listing, Lambda VPC access and X-Ray.
    expect(wildcardActions(template())).toEqual(
      [
        'dynamodb:ListStreams',
        // The large task's execution role (WP-709b).
        'ecr:GetAuthorizationToken',
        'xray:PutTelemetryRecords',
        'xray:PutTraceSegments',
        'ec2:AssignPrivateIpAddresses',
        'ec2:CreateNetworkInterface',
        'ec2:DeleteNetworkInterface',
        'ec2:DescribeNetworkInterfaces',
        'ec2:DescribeSubnets',
        'ec2:UnassignPrivateIpAddresses',
      ].sort(),
    );
    for (const action of wildcardActions(template())) {
      expect(WILDCARD_RESOURCE_ALLOW_LIST[action]).toMatch(/\w/);
    }
  });

  it('REQ-SEC-011 AC5 the wildcard helper flags an unlisted action on Resource "*"', () => {
    const stack = new Stack(new App(), 'Wildcard');
    const role = new Role(stack, 'R', { assumedBy: new ServicePrincipal('lambda.amazonaws.com') });
    role.addToPrincipalPolicy(new PolicyStatement({ actions: ['s3:GetObject'], resources: ['*'] }));
    expect(wildcardResourceViolations(Template.fromStack(stack))).toEqual([
      expect.stringContaining('s3:GetObject'),
    ]);
  });

  it('section 4 AC6 each queue is visible for at least six times its consumer timeout', () => {
    const t = template();
    for (const [queue, consumer] of Object.entries(CONSUMERS)) {
      const q = t.toJSON().Resources[queueId(t, `spur-${env}-${queue}`)] as Resource;
      const timeout = Number(fn(consumer).Properties.Timeout);
      expect(Number(q.Properties.VisibilityTimeout)).toBeGreaterThanOrEqual(6 * timeout);
    }
  });

  it('section 16 WP-311 AC7 housekeeping runs every 15 minutes and daily with its kind, through a role that may invoke only it', () => {
    const t = template();
    const [hkId] = functionsOf(t, env).housekeeping as [string, Resource];
    const schedules = resources(t, 'AWS::Scheduler::Schedule').map(([, s]) => s.Properties);
    const byKind = (kind: string) =>
      schedules.find((s) => (s.Target as { Input: string }).Input === JSON.stringify({ kind }));
    expect(byKind('every15m')?.ScheduleExpression).toBe('rate(15 minutes)');
    expect(String(byKind('daily')?.ScheduleExpression)).toMatch(/^cron\(\d+ \d+ \* \* \? \*\)$/);
    for (const s of schedules) {
      const target = s.Target as { Arn: unknown; RoleArn: { 'Fn::GetAtt': [string, string] } };
      const trust = JSON.stringify(
        (t.toJSON().Resources[target.RoleArn['Fn::GetAtt'][0]] as Resource).Properties
          .AssumeRolePolicyDocument,
      );
      expect(trust).toContain('"aws:SourceAccount"');
      // WP-855 AC1: Scheduler sends the schedule group's ARN, never the schedule's.
      expect(trust).toMatch(/"StringEquals":\{[^{]*"aws:SourceArn":/);
      expect(trust).toContain(':schedule-group/default"');
      expect(trust).not.toContain(':schedule/');
      expect(target.Arn).toEqual({ 'Fn::GetAtt': [hkId, 'Arn'] });
      const statements = roleStatements(t, target.RoleArn['Fn::GetAtt'][0]);
      expect(statements).toEqual([
        expect.objectContaining({
          Action: 'lambda:InvokeFunction',
          Resource: { 'Fn::GetAtt': [hkId, 'Arn'] },
        }),
      ]);
    }
  });

  it('REQ-SEC-011 WP-857 AC5 housekeeping reads only config snapshots and writes only poll schedules', () => {
    const statements = roleStatements(template(), roleIdOf(fn('housekeeping')));
    const withAction = (prefix: string) =>
      statements.filter((s) => asArray(s.Action).some((a) => a.startsWith(prefix)));
    const objects = withAction('s3:');
    expect(objects.map((s) => s.Action)).toEqual(['s3:GetObject']);
    expect(JSON.stringify(objects[0]?.Resource)).toContain('/t/*/config/*');
    const scheduler = withAction('scheduler:');
    expect(scheduler.map((s) => asArray(s.Action).sort())).toEqual([
      ['scheduler:CreateSchedule', 'scheduler:DeleteSchedule', 'scheduler:UpdateSchedule'],
    ]);
    expect(JSON.stringify(scheduler[0]?.Resource)).toContain(`:schedule/spur-${env}-polls/*`);
    expect(withAction('iam:')).toEqual([
      expect.objectContaining({
        Action: 'iam:PassRole',
        Resource: { 'Fn::GetAtt': [roleIdByName('poll-scheduler'), 'Arn'] },
        Condition: { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } },
      }),
    ]);
  });

  it('REQ-SEC-011 WP-311 housekeeping queries only GSI2, GSI3 and GSI5 among the indexes', () => {
    const statements = roleStatements(template(), roleIdOf(fn('housekeeping')));
    const indexResources = statements
      .flatMap((s) => asArray(s.Resource))
      .map((r) => JSON.stringify(r))
      .filter((r) => r.includes('/index/'));
    expect(indexResources.map((r) => r.match(/\/index\/([^"]+)/)?.[1]).sort()).toEqual([
      'GSI2',
      'GSI3',
      'GSI5',
    ]);
  });

  it('Q-289 REQ-SEC-011 AC8 the poll schedule group exists and its role can only send to the ingest queue', () => {
    const t = template();
    t.hasResourceProperties('AWS::Scheduler::ScheduleGroup', { Name: `spur-${env}-polls` });
    const [roleId, role] = resources(t, 'AWS::IAM::Role').find(
      ([, r]) => r.Properties.RoleName === `spur-${env}-poll-scheduler`,
    ) as [string, Resource];
    const trust = JSON.stringify(role.Properties.AssumeRolePolicyDocument);
    expect(trust).toContain('scheduler.amazonaws.com');
    expect(trust).toContain('"aws:SourceAccount"');
    // WP-855 AC1: Scheduler sends the schedule group's ARN, never the schedule's.
    expect(trust).toContain(`:schedule-group/spur-${env}-polls"`);
    expect(trust).not.toContain(':schedule/');
    const ingestId = queueId(t, `spur-${env}-ingest`);
    const statements = roleStatements(t, roleId);
    const sqs = statements.filter((s) => asArray(s.Action).some((a) => a.startsWith('sqs:')));
    expect(sqs).toEqual([
      expect.objectContaining({
        Action: 'sqs:SendMessage',
        Resource: { 'Fn::GetAtt': [ingestId, 'Arn'] },
      }),
    ]);
    for (const s of statements) {
      for (const action of asArray(s.Action)) expect(action).toMatch(/^(sqs:SendMessage|kms:)/);
    }
  });

  it('REQ-SRCH-001 section 4 AC9 the indexer reads the stream with ReportBatchItemFailures and an on-failure DLQ, and calls only the domain HTTP actions', () => {
    const t = template();
    const [indexerId, indexer] = functionsOf(t, env).indexer as [string, Resource];
    const [, mapping] = resources(t, 'AWS::Lambda::EventSourceMapping').find(
      ([, m]) => JSON.stringify(m.Properties.FunctionName) === JSON.stringify({ Ref: indexerId }),
    ) as [string, Resource];
    expect(JSON.stringify(mapping.Properties.EventSourceArn)).toContain(`spur-${env}-tracking`);
    expect(mapping.Properties).toMatchObject({
      StartingPosition: 'TRIM_HORIZON',
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
      MaximumRetryAttempts: config.indexerStream.retryAttempts,
      BatchSize: config.indexerStream.batchSize,
      DestinationConfig: {
        OnFailure: {
          Destination: { 'Fn::GetAtt': [queueId(t, `spur-${env}-indexer-dlq`), 'Arn'] },
        },
      },
    });
    const statements = roleStatements(t, roleIdOf(indexer));
    const es = statements.filter((s) => asArray(s.Action).some((a) => a.startsWith('es:')));
    expect(es).toHaveLength(1);
    for (const r of asArray((es[0] as PolicyStatementJson).Resource)) {
      expect(JSON.stringify(r)).toMatch(new RegExp(`spur-${env}-search:.*Domain.*Arn`));
    }
    for (const s of statements) {
      for (const action of asArray(s.Action)) {
        expect(action).toMatch(
          /^(es:ESHttp|dynamodb:(DescribeStream|GetRecords|GetShardIterator|ListStreams|GetItem|PutItem)$|sqs:|kms:|logs:|xray:Put(TraceSegments|TelemetryRecords)$|s3:GetObject$|secretsmanager:GetSecretValue$|ses:SendEmail$)/,
        );
      }
    }
    // The domain's resource policy names the indexer role by its fixed name.
    const domain = Object.values(
      synthEnvironment(env).templates.search.findResources('AWS::OpenSearchService::Domain'),
    )[0] as Resource;
    expect(JSON.stringify(domain.Properties.AccessPolicies)).toContain(`:role/spur-${env}-indexer`);
  });

  /** The queues a role may send to, by queue name, from its `sqs:SendMessage` statements. */
  const sendTargets = (roleId: string): string[] => {
    const t = template();
    const names = Object.fromEntries(
      resources(t, 'AWS::SQS::Queue').map(([id, q]) => [id, String(q.Properties.QueueName)]),
    );
    return roleStatements(t, roleId)
      .filter((s) => asArray(s.Action).includes('sqs:SendMessage'))
      .flatMap((s) => asArray(s.Resource))
      .map((r) => names[(r as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0]] ?? '?')
      .map((name) => name.replace(`spur-${env}-`, ''))
      .sort();
  };
  const roleIdByName = (roleName: string): string => {
    const found = resources(template(), 'AWS::IAM::Role').find(
      ([, r]) => r.Properties.RoleName === `spur-${env}-${roleName}`,
    );
    if (found === undefined) throw new Error(`no role ${roleName}`);
    return found[0];
  };

  it('REQ-SEC-011 each role may send only to its own queues', () => {
    const expected: Record<string, string[]> = {
      'poll-channel': ['ingest', 'large', 'process'],
      'job-process': ['deliver', 'flush', 'large', 'process'],
      'job-flush': ['deliver', 'flush'],
      'job-deliver': ['deliver', 'large', 'process'],
      'large-task': ['deliver', 'flush', 'large', 'process'],
      'large-pipe': [],
      housekeeping: ['deliver', 'flush', 'ingest', 'process'],
      indexer: ['indexer-dlq', 'webhook'],
      'channel-test': [],
      'job-webhook': ['webhook'],
      'poll-scheduler': ['ingest'],
      'housekeeping-scheduler': [],
    };
    for (const [role, queues] of Object.entries(expected)) {
      expect({ role, queues: sendTargets(roleIdByName(role)) }).toEqual({ role, queues });
    }
  });

  it('REQ-SEC-011 Q-715 channel secrets are read only under spur/<env>/channels/ and only by the functions that use them', () => {
    const readers = ['poll-channel', 'job-process', 'job-flush', 'job-deliver', 'channel-test'];
    for (const role of [...readers, 'housekeeping', 'indexer', 'poll-scheduler']) {
      const resources = roleStatements(template(), roleIdByName(role))
        .filter((s) => asArray(s.Action).some((a) => a.startsWith('secretsmanager:')))
        // The alert prefix (Q-806) has its own test below.
        .filter((s) => !JSON.stringify(s.Resource).includes(`:secret:spur/${env}/alerts/`))
        .flatMap((s) => {
          expect(s.Action).toBe('secretsmanager:GetSecretValue');
          return asArray(s.Resource);
        })
        .map((r) => JSON.stringify(r));
      if (!readers.includes(role)) {
        expect({ role, resources }).toEqual({ role, resources: [] });
        continue;
      }
      expect(resources).toHaveLength(1);
      const resource = resources[0] as string;
      expect(resource).toContain(
        `:secretsmanager:${config.region}:${DUMMY_ACCOUNTS[env]}:secret:spur/${env}/channels/*"`,
      );
      // Exactly one wildcard, at the end of the channel prefix.
      expect(resource.split('*')).toHaveLength(2);
    }
  });

  it('WP-713 AC8 AC10 Q-806 the indexer sends email from the sender only and reads only the alert webhook secret prefix', () => {
    const statements = roleStatements(template(), roleIdByName('indexer'));
    const secrets = statements.filter((s) =>
      asArray(s.Action).some((a) => a.startsWith('secretsmanager:')),
    );
    // Literal: the partition, then this account's alert prefix and nothing wider.
    const alertArn = `:secretsmanager:${config.region}:${DUMMY_ACCOUNTS[env]}:secret:spur/${env}/alerts/*`;
    expect(secrets.map((s) => [s.Action, s.Resource])).toEqual([
      [
        'secretsmanager:GetSecretValue',
        { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, alertArn]] },
      ],
    ]);
    const partition = { Ref: 'AWS::Partition' };
    const ses = statements.filter((s) => asArray(s.Action).some((a) => a.startsWith('ses:')));
    expect(ses).toEqual([
      {
        Effect: 'Allow',
        Action: 'ses:SendEmail',
        Resource: {
          'Fn::Join': [
            '',
            ['arn:', partition, `:ses:${config.region}:${DUMMY_ACCOUNTS[env]}:identity/*`],
          ],
        },
        Condition: { StringEquals: { 'ses:FromAddress': config.mailSender } },
      },
    ]);
    // Snapshot objects only, and the throttle and pointer items on the table without an index.
    const s3 = statements.filter((s) => asArray(s.Action).some((a) => a.startsWith('s3:')));
    expect(s3).toEqual([
      {
        Effect: 'Allow',
        Action: 's3:GetObject',
        Resource: {
          'Fn::Join': [
            '',
            [
              {
                'Fn::ImportValue': `spur-${env}-storage:ExportsOutputFnGetAttPayloadBucket357F5869ArnEABF17D1`,
              },
              '/t/*/config/*',
            ],
          ],
        },
      },
    ]);
    const table = statements.filter((s) =>
      asArray(s.Action).some((a) => a === 'dynamodb:GetItem' || a === 'dynamodb:PutItem'),
    );
    expect(table).toEqual([
      {
        Effect: 'Allow',
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        Resource: {
          'Fn::ImportValue': `spur-${env}-tracking:ExportsOutputFnGetAttTableCD117FA1ArnE2C8C204`,
        },
      },
    ]);
  });

  it('WP-713 the indexer gets the console URL and every function the alert secret prefix', () => {
    const [, indexer] = functionsOf(template(), env).indexer as [string, Resource];
    const variables = (indexer.Properties.Environment as { Variables: Record<string, string> })
      .Variables;
    expect(variables.SPUR_CONSOLE_URL).toBe(`https://${config.domains.console}`);
    expect(variables.SPUR_ALERT_SECRETS_PREFIX).toBe(`spur/${env}/alerts/`);
    // CR-092: the adapter maps `webhook/` refs; only the api role may use them (api.test.ts).
    expect(variables.SPUR_WEBHOOK_SECRETS_PREFIX).toBe(`spur/${env}/webhooks/`);
  });

  it('REQ-SEC-011 KMS: only Decrypt and GenerateDataKey, on the environment key, through the services each role uses', () => {
    const engine = {
      decrypt: ['dynamodb', 's3', 'secretsmanager', 'sqs'],
      generate: ['s3', 'sqs'],
    };
    const expected: Record<string, { decrypt: string[]; generate: string[] }> = {
      'poll-channel': engine,
      'job-process': engine,
      'job-flush': engine,
      'job-deliver': engine,
      housekeeping: { decrypt: ['dynamodb', 's3', 'sqs'], generate: ['sqs'] },
      indexer: { decrypt: ['dynamodb', 's3', 'secretsmanager', 'sqs'], generate: ['sqs'] },
      'channel-test': { decrypt: ['secretsmanager'], generate: [] },
      'job-webhook': { decrypt: ['dynamodb', 's3', 'secretsmanager', 'sqs'], generate: ['sqs'] },
      'poll-scheduler': { decrypt: ['sqs'], generate: ['sqs'] },
      'housekeeping-scheduler': { decrypt: [], generate: [] },
    };
    const keyImport = {
      'Fn::ImportValue': expect.stringMatching(new RegExp(`^spur-${env}-keys:`)),
    };
    for (const [role, use] of Object.entries(expected)) {
      const kms = roleStatements(template(), roleIdByName(role)).filter((s) =>
        asArray(s.Action).some((a) => a.startsWith('kms:')),
      );
      const services = (action: string) =>
        kms
          .filter((s) => asArray(s.Action).includes(action))
          .flatMap((s) => {
            expect(s.Resource).toEqual(keyImport);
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
        role,
        decrypt: services('kms:Decrypt'),
        generate: services('kms:GenerateDataKey'),
      }).toEqual({ role, ...use });
    }
  });

  it('REQ-ARC-002 REQ-SEC-003 AC10 every environment satisfies awsAdapterEnvSchema with SPUR_RUNTIME=aws and holds no secret', () => {
    for (const name of FUNCTION_NAMES) {
      const variables = (fn(name).Properties.Environment as { Variables: Record<string, unknown> })
        .Variables;
      expect(variables.SPUR_RUNTIME).toBe('aws');
      const rendered = Object.fromEntries(
        Object.entries(variables).map(([key, value]) => [key, render(key, value)]),
      );
      const parsed = awsAdapterEnvSchema.safeParse(rendered);
      expect(parsed.error?.issues ?? []).toEqual([]);
      // Literal values the config decides.
      expect(rendered).toMatchObject({
        SPUR_AWS_REGION: config.region,
        SPUR_SECRETS_PREFIX: `spur/${env}/channels/`,
        SPUR_SES_SENDER: config.mailSender,
      });
      // WP-603b: the pool's issuer, from the auth stack (auth.test.ts follows the reference).
      expect(JSON.stringify(variables.SPUR_OIDC_ISSUER)).toContain(`spur-${env}-auth:`);
      expect(JSON.stringify(variables.SPUR_OIDC_AUDIENCE)).toContain(`spur-${env}-auth:`);
      for (const [key, value] of Object.entries(variables)) {
        expect(forbiddenEnvironmentVariable(key)).toBeUndefined();
        expect(JSON.stringify(value)).not.toMatch(/resolve:secretsmanager|SecretString/);
      }
    }
  });

  it('Q-725 Q-726 the connection test runs in the channel subnets and no role in the stack may invoke it', () => {
    const t = template();
    const [testId, test] = functionsOf(t, env)['channel-test'] as [string, Resource];
    const vpc = test.Properties.VpcConfig as { SubnetIds: unknown[]; SecurityGroupIds: unknown[] };
    for (const subnet of vpc.SubnetIds) expect(JSON.stringify(subnet)).toMatch(/channelSubnet/);
    expect(JSON.stringify(vpc.SecurityGroupIds)).toContain('ChannelSecurityGroup');
    for (const { statement } of identityStatements(t)) {
      if (asArray(statement.Action).includes('lambda:InvokeFunction')) {
        expect(JSON.stringify(statement.Resource)).not.toContain(testId);
      }
    }
    const outputs = t.findOutputs('ChannelTestFunctionArn');
    expect(Object.values(outputs)[0]).toMatchObject({
      Export: { Name: `spur-${env}-channel-test-function-arn` },
    });
  });

  it('P6 note 3 no function has NODE_TLS_REJECT_UNAUTHORIZED, SPUR_DATABASE_URL or a password', () => {
    for (const t of Object.values(synthEnvironment(env).templates)) {
      for (const [, f] of resources(t, 'AWS::Lambda::Function')) {
        const variables = (f.Properties.Environment as { Variables?: object } | undefined)
          ?.Variables;
        for (const key of Object.keys(variables ?? {})) {
          expect(key).not.toBe('NODE_TLS_REJECT_UNAUTHORIZED');
          expect(key).not.toBe('SPUR_DATABASE_URL');
          expect(key).not.toMatch(/PASSWORD/i);
        }
      }
    }
  });

  it('WP-813 AC8 the webhook queue has a DLQ and redrive, and only job-webhook consumes it', () => {
    const t = template();
    const qid = queueId(t, `spur-${env}-webhook`);
    const queue = t.toJSON().Resources[qid] as Resource;
    expect(JSON.stringify(queue.Properties.KmsMasterKeyId)).toContain(`spur-${env}-keys`);
    expect(queue.Properties.RedrivePolicy).toEqual({
      maxReceiveCount: 5,
      deadLetterTargetArn: { 'Fn::GetAtt': [queueId(t, `spur-${env}-webhook-dlq`), 'Arn'] },
    });
    const [fid, f] = functionsOf(t, env)['job-webhook'] as [string, Resource];
    expect(Number(queue.Properties.VisibilityTimeout)).toBeGreaterThanOrEqual(
      6 * Number(f.Properties.Timeout),
    );
    const mappings = resources(t, 'AWS::Lambda::EventSourceMapping').map(([, m]) => m.Properties);
    // AC7: the webhook function reads only its queue, and nothing else reads that queue.
    const onQueue = mappings.filter((m) => json(m.EventSourceArn).includes(qid));
    const ofFunction = mappings.filter((m) => json(m.FunctionName) === json({ Ref: fid }));
    expect(onQueue).toEqual(ofFunction);
    expect(onQueue).toMatchObject([
      { BatchSize: 10, FunctionResponseTypes: ['ReportBatchItemFailures'] },
    ]);
    const vpc = f.Properties.VpcConfig as { SubnetIds: unknown[] };
    for (const subnet of vpc.SubnetIds) expect(json(subnet)).toMatch(/channelSubnet/);
  });

  it('WP-813 AC8 REQ-SEC-011 job-webhook is limited to its queue, the snapshots, the table and the webhook secrets', () => {
    const t = template();
    const role = roleIdByName('job-webhook');
    const qid = queueId(t, `spur-${env}-webhook`);
    for (const s of roleStatements(t, role)) {
      const actions = asArray(s.Action);
      const resource = json(s.Resource);
      if (actions.some((a) => a.startsWith('sqs:'))) {
        expect(resource).toBe(json({ 'Fn::GetAtt': [qid, 'Arn'] }));
      } else if (actions.some((a) => a.startsWith('s3:'))) {
        expect(actions).toEqual(['s3:GetObject']);
        expect(resource).toMatch(/\/t\/\*\/config\/\*"/);
      } else if (actions.some((a) => a.startsWith('dynamodb:'))) {
        expect(actions.sort()).toEqual([
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
        ]);
        expect(resource).not.toContain('/index/');
      } else if (actions.some((a) => a.startsWith('secretsmanager:'))) {
        expect(resource).toContain(`:secret:spur/${env}/webhooks/*`);
      } else {
        expect({ actions, ok: actions.every((a) => /^(kms|ec2|xray|logs):/.test(a)) }).toEqual({
          actions,
          ok: true,
        });
      }
    }
  });

  it('WP-813 AC9 REQ-SEC-011 job-webhook may only Get and Describe secrets, only under spur/<env>/webhooks/', () => {
    const statements = roleStatements(template(), roleIdByName('job-webhook')).filter((s) =>
      asArray(s.Action).some((a) => a.startsWith('secretsmanager:') || a === '*'),
    );
    expect(statements.map((s) => asArray(s.Action).sort())).toEqual([
      ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
    ]);
    const arn = `:secretsmanager:${config.region}:${DUMMY_ACCOUNTS[env]}:secret:spur/${env}/webhooks/*`;
    expect(asArray(statements[0]?.Resource).map(json)).toEqual([
      json({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, arn]] }),
    ]);
  });

  it('section 6 outputs the queue URLs and ARNs, DLQ ARNs and function names', () => {
    const outputs = template().findOutputs('*') as Record<string, { Export?: { Name: string } }>;
    const names = Object.values(outputs).map((o) => o.Export?.Name);
    for (const queue of JOB_QUEUES) {
      expect(names).toContain(`spur-${env}-${queue}-queue-url`);
      expect(names).toContain(`spur-${env}-${queue}-queue-arn`);
      expect(names).toContain(`spur-${env}-${queue}-dlq-arn`);
    }
    expect(names).toContain(`spur-${env}-indexer-dlq-arn`);
    expect(names).toContain(`spur-${env}-webhook-queue-url`);
    expect(names).toContain(`spur-${env}-webhook-dlq-arn`);
    for (const name of FUNCTION_NAMES) expect(names).toContain(`spur-${env}-${name}-function-name`);
  });
});

describe('Q-725 Q-726 WorkersStack.grantChannelTestInvoke', () => {
  it('Q-726 grants lambda:InvokeFunction on the connection test function only', () => {
    const app = new App({ context: { ...SPUR_APP_CONTEXT } });
    const config = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    const api = new Stack(app, 'spur-test-api-probe', {
      env: { account: config.account, region: config.region },
    });
    const role = new Role(api, 'ApiRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    stacks.workers.grantChannelTestInvoke(role);
    const statements = identityStatements(Template.fromStack(api)).map((s) => s.statement);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.Action).toBe('lambda:InvokeFunction');
    const resource = JSON.stringify(statements[0]?.Resource);
    expect(resource).toContain('ChannelTest');
    expect(resource).not.toContain('"*"');
  });
});

describe('P6 note 3 FunctionEnvironmentGuard', () => {
  it('P6 note 3 synth fails when a function sets NODE_TLS_REJECT_UNAUTHORIZED', () => {
    const app = new App();
    const stack = new Stack(app, 'Guarded');
    new LambdaFunction(stack, 'F', {
      runtime: Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: Code.fromInline('export const handler = () => {};'),
      environment: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    });
    Aspects.of(stack).add(new FunctionEnvironmentGuard());
    expect(() => app.synth()).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  /** The real app, with a hook to change it before synth. */
  const realApp = () => {
    const app = new App({ context: { ...SPUR_APP_CONTEXT } });
    const config = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
    const stacks = buildSpurApp(app, config, {
      functionCode: stubFunctionCode,
      webCode: stubWebCode,
      taskImage: stubTaskImage,
    });
    const cfn = stacks.workers.functions.process.function.node.defaultChild as CfnResource;
    return { app, stacks, cfn };
  };

  it('P6 note 3 buildSpurApp applies the guard: a forbidden variable in the real app fails synth', () => {
    const { app, stacks } = realApp();
    stacks.workers.functions.process.function.addEnvironment('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    expect(() => app.synth()).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  it('P6 note 3 an escape-hatch property override is caught', () => {
    const { app, cfn } = realApp();
    cfn.addPropertyOverride('Environment.Variables.NODE_TLS_REJECT_UNAUTHORIZED', '0');
    expect(() => app.synth()).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  it('P6 note 3 an override added by a later aspect is caught', () => {
    const { app, stacks } = realApp();
    Aspects.of(stacks.workers).add({
      visit(node) {
        if (node === stacks.workers.functions.flush.function.node.defaultChild) {
          (node as CfnResource).addPropertyOverride(
            'Environment.Variables.NODE_TLS_REJECT_UNAUTHORIZED',
            '0',
          );
        }
      },
    });
    expect(() => app.synth()).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  it('P6 note 3 a raw CfnResource of type AWS::Lambda::Function in a new stack is caught', () => {
    const { app } = realApp();
    const later = new Stack(app, 'spur-test-later');
    new CfnResource(later, 'Raw', {
      type: 'AWS::Lambda::Function',
      properties: { Environment: { Variables: { SPUR_DATABASE_URL: 'postgres://x' } } },
    });
    expect(() => app.synth()).toThrow(/SPUR_DATABASE_URL/);
  });

  it('P6 note 3 REQ-SEC-003 refuses database URLs, passwords, access keys and endpoint overrides', () => {
    for (const name of [
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'SPUR_DATABASE_URL',
      'DB_PASSWORD',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ENDPOINT_URL',
      'AWS_ENDPOINT_URL_S3',
    ]) {
      expect(forbiddenEnvironmentVariable(name)).toMatch(/\w/);
    }
    expect(forbiddenEnvironmentVariable('SPUR_S3_BUCKET')).toBeUndefined();
  });
});
