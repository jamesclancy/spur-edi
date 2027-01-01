import { readFileSync } from 'node:fs';
import { awsAdapterEnvSchema } from '@spur/adapters-aws';
import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENTS,
  EnvironmentConfigError,
  loadEnvironmentConfig,
  parseEnvironmentConfig,
} from '../src/config/index.ts';
import {
  isFargateSize,
  LAMBDA_MAX_FILE_BYTES,
  LARGE_LEASE_SECONDS,
  LARGE_TASK_LEASE_MARGIN_SECONDS,
} from '../src/config/schema.ts';
import { LARGE_TASK_KILL_AFTER_SECONDS } from '../src/functions/task-image.ts';
import { LARGE_TASK_CONTAINER } from '../src/stacks/workers-stack.ts';
import { type PolicyStatementJson, wildcardResourceViolations } from './iam.ts';
import { ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Resource = { Type: string; Properties: Record<string, unknown> };

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function resources(template: Template, type: string): [string, Resource][] {
  return Object.entries(template.findResources(type) as Record<string, Resource>);
}

function only(template: Template, type: string): [string, Resource] {
  const found = resources(template, type);
  expect(found).toHaveLength(1);
  return found[0] as [string, Resource];
}

/** A stand-in for a deploy-time value, chosen by the variable's name (as in workers.test.ts). */
function render(name: string, value: unknown, inJoin = false): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join !== undefined) return join[1].map((part) => render(name, part, true)).join(join[0]);
  if (name.endsWith('_ARN') || name.endsWith('_KMS_KEY_ID')) {
    return 'arn:aws:service:us-east-1:111111111111:stand-in';
  }
  if (name.endsWith('_URL')) return inJoin ? 'stand-in.example' : 'https://stand-in.example/q';
  return 'stand-in-name';
}

const runbook = () =>
  readFileSync(new URL('../../../docs/runbooks/dlq-messages.md', import.meta.url), 'utf8');

describe.each(ENVIRONMENT_NAMES)('WP-709b large-file path (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const synth = () => synthEnvironment(env);
  const template = () => synth().templates.workers;
  const queueId = (name: string): string => {
    const found = resources(template(), 'AWS::SQS::Queue').find(
      ([, q]) => q.Properties.QueueName === `spur-${env}-${name}`,
    );
    if (found === undefined) throw new Error(`no queue ${name}`);
    return found[0];
  };
  const roleId = (name: string): string => {
    const found = resources(template(), 'AWS::IAM::Role').find(
      ([, r]) => r.Properties.RoleName === `spur-${env}-${name}`,
    );
    if (found === undefined) throw new Error(`no role ${name}`);
    return found[0];
  };
  /** The statements of the policies attached to one role, in one template. */
  const statementsOf = (id: string, t = template()): PolicyStatementJson[] =>
    resources(t, 'AWS::IAM::Policy')
      .filter(([, p]) => JSON.stringify(p.Properties.Roles).includes(`"${id}"`))
      .flatMap(
        ([, p]) => (p.Properties.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement,
      );
  const container = () => {
    const [, task] = only(template(), 'AWS::ECS::TaskDefinition');
    const defs = task.Properties.ContainerDefinitions as Record<string, unknown>[];
    expect(defs).toHaveLength(1);
    return defs[0] as Record<string, unknown>;
  };
  const pipe = () => only(template(), 'AWS::Pipes::Pipe')[1].Properties;

  it('WP-709b AC1 CR-044 the large queue has a DLQ with maxReceiveCount 5, encrypted with the environment key', () => {
    const t = template();
    const queue = t.toJSON().Resources[queueId('large')] as Resource;
    expect(queue.Properties.RedrivePolicy).toEqual({
      deadLetterTargetArn: { 'Fn::GetAtt': [queueId('large-dlq'), 'Arn'] },
      maxReceiveCount: 5,
    });
    const dlq = t.toJSON().Resources[queueId('large-dlq')] as Resource;
    expect(dlq.Properties.MessageRetentionPeriod).toBe(14 * 24 * 3600);
    for (const q of [queue, dlq]) {
      expect(JSON.stringify(q.Properties.KmsMasterKeyId)).toContain(`spur-${env}-keys`);
    }
    // Nothing but the Pipe consumes it: no Lambda event source reads the large queue.
    for (const [, mapping] of resources(t, 'AWS::Lambda::EventSourceMapping')) {
      expect(JSON.stringify(mapping.Properties.EventSourceArn)).not.toContain(queueId('large'));
    }
  });

  it('WP-709b AC1 CR-044 Q-800 the Pipe reads the large queue one message at a time and starts the task with the body as SPUR_JOB', () => {
    const t = template();
    const [taskId] = only(t, 'AWS::ECS::TaskDefinition');
    const [clusterId] = only(t, 'AWS::ECS::Cluster');
    const props = pipe();
    expect(props.Name).toBe(`spur-${env}-large`);
    expect(props.DesiredState).toBe('RUNNING');
    expect(props.Source).toEqual({ 'Fn::GetAtt': [queueId('large'), 'Arn'] });
    expect(props.SourceParameters).toEqual({ SqsQueueParameters: { BatchSize: 1 } });
    expect(props.Target).toEqual({ 'Fn::GetAtt': [clusterId, 'Arn'] });
    expect(props.RoleArn).toEqual({ 'Fn::GetAtt': [roleId('large-pipe'), 'Arn'] });
    const ecs = (props.TargetParameters as { EcsTaskParameters: Record<string, unknown> })
      .EcsTaskParameters;
    expect(ecs).toMatchObject({
      TaskDefinitionArn: { Ref: taskId },
      LaunchType: 'FARGATE',
      TaskCount: 1,
      Overrides: {
        ContainerOverrides: [
          {
            Name: LARGE_TASK_CONTAINER,
            Environment: [
              { Name: 'SPUR_JOB', Value: '$.body' },
              // Q-800: the receive count, so the engine's attempt rules see it.
              { Name: 'SPUR_JOB_RECEIVE_COUNT', Value: '$.attributes.ApproximateReceiveCount' },
            ],
          },
        ],
      },
    });
    expect(container().Name).toBe(LARGE_TASK_CONTAINER);
  });

  it('WP-709b AC2 the task runs on arm64 Fargate in the channel subnets without a public IP, sized from the config', () => {
    const [, task] = only(template(), 'AWS::ECS::TaskDefinition');
    const size = config.largeFiles.task;
    expect(task.Properties).toMatchObject({
      Family: `spur-${env}-large`,
      RequiresCompatibilities: ['FARGATE'],
      NetworkMode: 'awsvpc',
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      Cpu: String(size.cpu),
      Memory: String(size.memoryMiB),
      EphemeralStorage: { SizeInGiB: size.ephemeralStorageGiB },
      TaskRoleArn: { 'Fn::GetAtt': [roleId('large-task'), 'Arn'] },
      ExecutionRoleArn: { 'Fn::GetAtt': [roleId('large-execution'), 'Arn'] },
    });
    const ecs = (pipe().TargetParameters as { EcsTaskParameters: Record<string, unknown> })
      .EcsTaskParameters;
    const vpc = (
      ecs.NetworkConfiguration as {
        AwsvpcConfiguration: {
          AssignPublicIp: string;
          Subnets: unknown[];
          SecurityGroups: unknown[];
        };
      }
    ).AwsvpcConfiguration;
    expect(vpc.AssignPublicIp).toBe('DISABLED');
    // The channel subnets, behind the NAT Elastic IPs partners allowlist (section 4).
    expect(vpc.Subnets).toHaveLength(config.availabilityZones.length);
    for (const subnet of vpc.Subnets) expect(JSON.stringify(subnet)).toMatch(/channelSubnet/);
    expect(JSON.stringify(vpc.SecurityGroups)).toContain('ChannelSecurityGroup');
  });

  it('WP-709b AC2 the container gets the aws adapter environment and SPUR_LARGE_FILE_MAX_BYTES, and stops inside its lease, under an init process', () => {
    const def = container();
    const variables = Object.fromEntries(
      (def.Environment as { Name: string; Value: unknown }[]).map((v) => [
        v.Name,
        render(v.Name, v.Value),
      ]),
    );
    expect(awsAdapterEnvSchema.safeParse(variables).error?.issues ?? []).toEqual([]);
    expect(variables).toMatchObject({
      SPUR_RUNTIME: 'aws',
      SPUR_SQS_LARGE_URL: expect.stringMatching(/^https:/),
      SPUR_LARGE_FILE_MAX_BYTES: String(config.largeFiles.maxFileBytes),
    });
    expect(variables.SPUR_JOB).toBeUndefined();
    const timeout = config.largeFiles.task.timeoutSeconds;
    // SIGTERM at the timeout, SIGKILL a minute later, both inside the lease margin.
    expect(def.Command).toEqual([
      'timeout',
      '-s',
      'TERM',
      '-k',
      '60',
      String(timeout),
      'node',
      'dist/index.js',
    ]);
    expect(timeout + 60).toBeLessThan(LARGE_LEASE_SECONDS - 60);
    expect(LARGE_TASK_KILL_AFTER_SECONDS).toBeLessThan(LARGE_TASK_LEASE_MARGIN_SECONDS);
    // #386 review: without an init as PID 1 the SIGTERM never reaches node, so the task would run
    // past its lease. The int test (test/int/task-image.int.test.ts) proves the mechanism.
    expect(def.LinuxParameters).toMatchObject({ InitProcessEnabled: true });
    expect(JSON.stringify(def.LogConfiguration)).toContain('awslogs');
    const [, logs] = resources(template(), 'AWS::Logs::LogGroup').find(
      ([, g]) => g.Properties.LogGroupName === `/aws/ecs/spur-${env}-large`,
    ) as [string, Resource];
    expect(logs.Properties.RetentionInDays).toBe(config.logRetentionDays);
  });

  it('WP-709b AC3 section 2 no ECS service runs all the time', () => {
    for (const t of Object.values(synth().templates)) {
      for (const [, service] of resources(t, 'AWS::ECS::Service')) {
        expect(Number(service.Properties.DesiredCount ?? 1)).toBe(0);
      }
    }
    expect(resources(template(), 'AWS::ECS::Service')).toEqual([]);
  });

  it('WP-709b AC4 REQ-SEC-011 the task role grants nothing beyond job-process and job-deliver combined', () => {
    const t = template();
    const fnRole = (name: string) => {
      const [, fn] = resources(t, 'AWS::Lambda::Function').find(
        ([, f]) => f.Properties.FunctionName === `spur-${env}-${name}`,
      ) as [string, Resource];
      return (fn.Properties.Role as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0];
    };
    const grants = (statements: PolicyStatementJson[]) =>
      statements.flatMap((s) =>
        asArray(s.Action).flatMap((action) =>
          asArray(s.Resource as unknown).map((resource) =>
            JSON.stringify([s.Effect, action, resource, s.Condition ?? null]),
          ),
        ),
      );
    const allowed = new Set([
      ...grants(statementsOf(fnRole('job-process'))),
      ...grants(statementsOf(fnRole('job-deliver'))),
    ]);
    const task = grants(statementsOf(roleId('large-task')));
    expect(task.length).toBeGreaterThan(0);
    expect(task.filter((g) => !allowed.has(g))).toEqual([]);
    // The data permissions both stages need are all there: table, objects, secrets, queues, and
    // AS2 where the environment has a Transfer Family server (WP-844: not in test).
    const actions = new Set(task.map((g) => (JSON.parse(g) as string[])[1]));
    const transferOn = config.inbound.transfer !== undefined;
    for (const action of [
      'dynamodb:UpdateItem',
      's3:PutObject',
      'secretsmanager:GetSecretValue',
      'sqs:SendMessage',
      'kms:GenerateDataKey',
    ]) {
      expect(actions).toContain(action);
    }
    expect(actions.has('transfer:StartFileTransfer')).toBe(transferOn);
    // ECS tasks assume it only from this account.
    const role = t.toJSON().Resources[roleId('large-task')] as Resource;
    expect(JSON.stringify(role.Properties.AssumeRolePolicyDocument)).toContain(
      'ecs-tasks.amazonaws.com',
    );
    expect(role.Properties.ManagedPolicyArns).toBeUndefined();
    // The IAM audit (iam-audit.test.ts) walks the new roles with every other.
    expect(wildcardResourceViolations(t)).toEqual([]);
  });

  it('WP-709b AC4 REQ-SEC-011 the Pipe role reads only the large queue, runs only the task and passes only its roles', () => {
    const t = template();
    const [taskId] = only(t, 'AWS::ECS::TaskDefinition');
    const [clusterId] = only(t, 'AWS::ECS::Cluster');
    const statements = statementsOf(roleId('large-pipe'));
    const byAction = (action: string) =>
      statements.filter((s) => asArray(s.Action).includes(action));
    const actions = statements.flatMap((s) => asArray(s.Action)).sort();
    expect(actions).toEqual(
      [
        'iam:PassRole',
        'ecs:RunTask',
        'kms:Decrypt',
        'sqs:ChangeMessageVisibility',
        'sqs:DeleteMessage',
        'sqs:GetQueueAttributes',
        'sqs:ReceiveMessage',
      ].sort(),
    );
    for (const s of byAction('sqs:ReceiveMessage')) {
      expect(s.Resource).toEqual({ 'Fn::GetAtt': [queueId('large'), 'Arn'] });
    }
    const [run] = byAction('ecs:RunTask');
    expect(run?.Resource).toEqual({ Ref: taskId });
    expect(run?.Condition).toEqual({
      ArnEquals: { 'ecs:cluster': { 'Fn::GetAtt': [clusterId, 'Arn'] } },
    });
    const [pass] = byAction('iam:PassRole');
    expect(asArray(pass?.Resource as unknown[])).toEqual([
      { 'Fn::GetAtt': [roleId('large-task'), 'Arn'] },
      { 'Fn::GetAtt': [roleId('large-execution'), 'Arn'] },
    ]);
    expect(pass?.Condition).toEqual({
      StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' },
    });
    const [decrypt] = byAction('kms:Decrypt');
    expect(JSON.stringify(decrypt?.Condition)).toContain(`sqs.${config.region}.amazonaws.com`);
    const role = t.toJSON().Resources[roleId('large-pipe')] as Resource;
    const trust = JSON.stringify(role.Properties.AssumeRolePolicyDocument);
    expect(trust).toContain('pipes.amazonaws.com');
    expect(trust).toContain('aws:SourceAccount');
  });

  it('WP-709b AC4 REQ-SEC-011 the execution role only pulls the image and writes the task log', () => {
    const statements = statementsOf(roleId('large-execution'));
    const actions = new Set(statements.flatMap((s) => asArray(s.Action)));
    for (const action of actions) expect(action).toMatch(/^(ecr|logs):/);
    expect(actions).toContain('ecr:BatchGetImage');
    expect(actions).toContain('logs:PutLogEvents');
    for (const s of statements) {
      if (asArray(s.Resource as unknown).includes('*')) {
        expect(asArray(s.Action)).toEqual(['ecr:GetAuthorizationToken']);
      }
    }
  });

  it('WP-709b deliverable 4 Q-917 the ingest, job-process and job-deliver roles may send to large; housekeeping may not', () => {
    const largeArn = JSON.stringify({ 'Fn::GetAtt': [queueId('large'), 'Arn'] });
    const sendsToLarge = (statements: PolicyStatementJson[]) =>
      statements.some(
        (s) =>
          asArray(s.Action).includes('sqs:SendMessage') &&
          asArray(s.Resource as unknown).some((r) => JSON.stringify(r) === largeArn),
      );
    for (const name of ['poll-channel', 'job-process', 'job-deliver', 'large-task']) {
      expect({ name, large: sendsToLarge(statementsOf(roleId(name))) }).toEqual({
        name,
        large: true,
      });
    }
    for (const name of ['job-flush', 'housekeeping', 'channel-test']) {
      expect({ name, large: sendsToLarge(statementsOf(roleId(name))) }).toEqual({
        name,
        large: false,
      });
    }
    // job-ingest, in the inbound stack, by the imported queue ARN.
    const inbound = synth().templates.inbound;
    const ingest = resources(inbound, 'AWS::IAM::Role').find(
      ([, r]) => r.Properties.RoleName === `spur-${env}-job-ingest`,
    ) as [string, Resource];
    const sends = statementsOf(ingest[0], inbound)
      .filter((s) => asArray(s.Action).includes('sqs:SendMessage'))
      .map((s) => JSON.stringify(s.Resource));
    expect(sends.some((r) => r.includes('LargeQueue'))).toBe(true);
  });

  it('WP-709b AC6 Q-800 every function of every stack gets SPUR_SQS_LARGE_URL and SPUR_LARGE_FILE_MAX_BYTES', () => {
    for (const t of [synth().templates.workers, synth().templates.inbound, synth().templates.api]) {
      for (const [, fn] of resources(t, 'AWS::Lambda::Function')) {
        const variables = (fn.Properties.Environment as { Variables?: Record<string, unknown> })
          ?.Variables;
        if (variables?.SPUR_RUNTIME !== 'aws' || variables.SPUR_S3_BUCKET === undefined) continue;
        expect({ fn: fn.Properties.FunctionName, url: variables.SPUR_SQS_LARGE_URL }).toEqual({
          fn: fn.Properties.FunctionName,
          url: expect.anything(),
        });
        expect(variables.SPUR_LARGE_FILE_MAX_BYTES).toBe(String(config.largeFiles.maxFileBytes));
      }
    }
  });

  it('WP-709b AC5 section 16 the large DLQ has the DLQ alarm, and its runbook covers it', () => {
    const alarms = resources(synth().templates.observability, 'AWS::CloudWatch::Alarm').filter(
      ([, a]) => JSON.stringify(a.Properties).includes(`"spur-${env}-large-dlq"`),
    );
    expect(alarms).toHaveLength(1);
    const [, alarm] = alarms[0] as [string, Resource];
    expect(alarm.Properties.Tags).toContainEqual({ Key: 'spur:alarm-id', Value: 'dlq-messages' });
    expect(alarm.Properties.Threshold).toBe(0);
    expect(runbook()).toMatch(/`large`/);
    expect(runbook()).toMatch(/spur-<env>-large/);
  });

  it('WP-709b section 6 outputs the large queue URL and ARN and its DLQ ARN', () => {
    const outputs = template().findOutputs('*') as Record<string, { Export?: { Name: string } }>;
    const names = Object.values(outputs).map((o) => o.Export?.Name);
    for (const name of ['large-queue-url', 'large-queue-arn', 'large-dlq-arn']) {
      expect(names).toContain(`spur-${env}-${name}`);
    }
  });
});

describe('WP-709b large-file config', () => {
  const valid = () => structuredClone(ENVIRONMENTS.test) as Record<string, unknown>;
  const withLarge = (patch: Record<string, unknown>, task: Record<string, unknown> = {}) => {
    const large = valid().largeFiles as { task: Record<string, unknown> };
    return { ...valid(), largeFiles: { ...large, ...patch, task: { ...large.task, ...task } } };
  };
  const messageOf = (input: unknown): string => {
    try {
      parseEnvironmentConfig(input);
    } catch (error) {
      expect(error).toBeInstanceOf(EnvironmentConfigError);
      return (error as Error).message;
    }
    throw new Error('expected the config to be refused');
  };

  it('WP-709b CR-044 every committed environment uses the CR-044 sizes', () => {
    for (const name of ENVIRONMENT_NAMES) {
      expect(loadEnvironmentConfig(name).largeFiles).toEqual({
        maxFileBytes: 2 * 1024 ** 3,
        task: { cpu: 2048, memoryMiB: 8192, ephemeralStorageGiB: 50, timeoutSeconds: 12_600 },
      });
    }
  });

  it('WP-709b AC2 a CPU and memory pair Fargate does not offer is refused', () => {
    expect(isFargateSize(2048, 8192)).toBe(true);
    expect(isFargateSize(256, 512)).toBe(true);
    expect(isFargateSize(2048, 2048)).toBe(false);
    expect(isFargateSize(1000, 4096)).toBe(false);
    expect(isFargateSize(1024, 2500)).toBe(false);
    expect(messageOf(withLarge({}, { cpu: 2048, memoryMiB: 2048 }))).toMatch(
      /largeFiles\.task\.memoryMiB: 2048 CPU with 2048 MiB is not a Fargate size/,
    );
    expect(messageOf(withLarge({}, { ephemeralStorageGiB: 201 }))).toMatch(
      /largeFiles\.task\.ephemeralStorageGiB/,
    );
  });

  it('WP-709b the task timeout stays inside the lease of a large job', () => {
    expect(LARGE_LEASE_SECONDS).toBe(4 * 60 * 60);
    expect(messageOf(withLarge({}, { timeoutSeconds: LARGE_LEASE_SECONDS }))).toMatch(
      /largeFiles\.task\.timeoutSeconds/,
    );
  });

  it('WP-709b CR-044 the large-file cap must be above the Lambda cap', () => {
    expect(messageOf(withLarge({ maxFileBytes: LAMBDA_MAX_FILE_BYTES }))).toMatch(
      /largeFiles\.maxFileBytes/,
    );
  });
});
