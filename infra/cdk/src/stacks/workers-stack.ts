import { INDEX_NAMES, type IndexName } from '@spur/tracking';
import { Aws, CfnOutput, Duration } from 'aws-cdk-lib';
import { type ITable, Table } from 'aws-cdk-lib/aws-dynamodb';
import type { ISecurityGroup, IVpc } from 'aws-cdk-lib/aws-ec2';
import {
  Cluster,
  CpuArchitecture,
  FargateTaskDefinition,
  LinuxParameters,
  LogDrivers,
  OperatingSystemFamily,
} from 'aws-cdk-lib/aws-ecs';
import {
  Effect,
  type IGrantable,
  type IRole,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import { type IKey, Key } from 'aws-cdk-lib/aws-kms';
import { StartingPosition } from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource, SqsDlq, SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnPipe } from 'aws-cdk-lib/aws-pipes';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { CfnSchedule, CfnScheduleGroup } from 'aws-cdk-lib/aws-scheduler';
import type { Queue, QueueProps } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { DEFAULT_SCHEDULE_GROUP, schedulerPrincipal } from '../constructs/scheduler-principal.ts';
import {
  type FunctionSize,
  SpurFunction,
  type SpurFunctionEnvironment,
} from '../constructs/spur-function.ts';
import type { FunctionCodeFactory, FunctionEntry } from '../functions/bundle.ts';
import {
  LARGE_TASK_ENTRY,
  LARGE_TASK_INIT_PROCESS,
  largeTaskCommand,
  type TaskImageFactory,
} from '../functions/task-image.ts';
import type { AuthStack } from './auth-stack.ts';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import { secretNames } from './data-stack.ts';
import {
  DLQ_RETENTION,
  encryptedQueue,
  grantKey,
  grantSend,
  grantTable,
  type KeyUse,
} from './grants.ts';
import { SUBNET_GROUPS } from './network-stack.ts';
import type { SearchStack } from './search-stack.ts';

/** The engine's job queues (section 4), in the order jobs flow. */
export const JOB_QUEUES = ['ingest', 'process', 'flush', 'deliver'] as const;
export type JobQueueName = (typeof JOB_QUEUES)[number];

/** The `large` queue's container in the task definition, which the Pipe's overrides name. */
export const LARGE_TASK_CONTAINER = 'large';
/**
 * The `large` queue's visibility timeout: the Pipe deletes a message once `RunTask` succeeds, so a
 * message comes back only when starting the task failed; five such receives move it to the DLQ.
 */
const LARGE_VISIBILITY_TIMEOUT = Duration.minutes(5);

/** Section 4: a message goes to the queue's DLQ after five receives. */
export const MAX_RECEIVE_COUNT = 5;
/** At least six times the consumer's timeout, so a slow batch is not received twice. */
export const VISIBILITY_TIMEOUT_FACTOR = 6;
/** Section 4, NFR-09: ten messages per invocation, failures reported per message. */
export const SQS_BATCH_SIZE = 10;
/** Lambda's limit on an SQS event source's maximum concurrency (its minimum is 2). */
const MAX_SQS_CONCURRENCY = 1000;

/** Entry files of the functions, relative to the repository root. */
export const FUNCTION_ENTRIES = {
  // Q-691: `poll-channel` is the `ingest` queue consumer.
  pollChannel: {
    path: 'apps/worker/src/lambda/poll-channel.ts',
    scriptSandbox: true,
    compiles: false,
  },
  process: { path: 'apps/worker/src/lambda/process.ts', scriptSandbox: true, compiles: false },
  flush: { path: 'apps/worker/src/lambda/flush.ts', scriptSandbox: true, compiles: false },
  deliver: { path: 'apps/worker/src/lambda/deliver.ts', scriptSandbox: true, compiles: false },
  housekeeping: {
    path: 'apps/worker/src/lambda/housekeeping.ts',
    scriptSandbox: true,
    compiles: false,
  },
  indexer: { path: 'apps/indexer/src/lambda.ts', scriptSandbox: false, compiles: false },
  channelTest: {
    path: 'apps/worker/src/lambda/channel-test.ts',
    scriptSandbox: true,
    compiles: false,
  },
  // WP-813: the `webhook` queue consumer.
  webhook: { path: 'apps/worker/src/lambda/webhook.ts', scriptSandbox: true, compiles: false },
} as const satisfies Record<string, FunctionEntry>;
export type FunctionKey = keyof typeof FUNCTION_ENTRIES;

/**
 * The indexes housekeeping queries (WP-311), taken from `INDEX_NAMES` so no index name is typed
 * here (REQ-TRK-001): GSI2 (acks due), GSI3 (expired leases) and GSI5 (both the queued and the
 * merge-file families).
 */
export const HOUSEKEEPING_INDEXES: readonly IndexName[] = [
  INDEX_NAMES[1],
  INDEX_NAMES[2],
  INDEX_NAMES[4],
];

/** Object actions of the S3 blob store; puts carry the retention tag (Q-703). */
const OBJECT_ACTIONS = ['s3:GetObject', 's3:PutObject', 's3:PutObjectTagging', 's3:DeleteObject'];

/** Engine stages read and write queues and objects, and read the table and channel secrets. */
const ENGINE_KEY_USE: KeyUse = {
  decrypt: ['sqs', 's3', 'dynamodb', 'secretsmanager'],
  generate: ['sqs', 's3'],
};

/** The queues each engine stage sends jobs to (its own for delayed requeues). */
const SENDS_TO = {
  pollChannel: ['ingest', 'process'],
  process: ['process', 'flush', 'deliver'],
  flush: ['flush', 'deliver'],
  // `http-out` with `storeResponse` receives the response into `process`.
  deliver: ['deliver', 'process'],
} as const satisfies Partial<Record<FunctionKey, readonly JobQueueName[]>>;

/**
 * The stages that send a job to `large` (CR-044, WP-709b deliverable 4): the receive sink in
 * `poll-channel` (and `job-ingest`, in the inbound stack), and the `process` and `deliver`
 * consumers, which pass on a job of a file above the Lambda cap that a retry, resend or sweep sent
 * them (Q-917).
 */
const SENDS_TO_LARGE = [
  'pollChannel',
  'process',
  'deliver',
] as const satisfies readonly (keyof typeof SENDS_TO)[];

export interface WorkersStackProps extends SpurStackProps {
  readonly key: IKey;
  readonly vpc: IVpc;
  readonly channelSecurityGroup: ISecurityGroup;
  readonly payloadBucket: IBucket;
  readonly trackingTable: ITable;
  readonly search: SearchStack;
  /** The user pool whose issuer and client id every function gets (WP-603b). */
  readonly auth: AuthStack;
  readonly functionCode: FunctionCodeFactory;
  /** The `large` task's container image: the bundle with apps/worker/Dockerfile, or a stub. */
  readonly taskImage: TaskImageFactory;
}

/** The `aws` adapter environment, plus the large-file cap every receive and the task share. */
export type WorkersEnvironment = SpurFunctionEnvironment & {
  readonly SPUR_LARGE_FILE_MAX_BYTES: string;
};

/** The queues with a DLQ of their own in this stack. */
export type DeadLetterQueueName = JobQueueName | 'indexer' | 'large' | 'webhook';

const pascal = (name: string) =>
  name.replace(/(^|-)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());

/**
 * The engine's queues and the functions that consume them (WP-602, section 4): four job queues
 * with DLQs, `poll-channel` and `job-deliver` in the channel subnets, `job-process`, `job-flush`,
 * `housekeeping` and `indexer` outside the VPC, the connection test function (Q-725), the poll
 * schedule group with its execution role (Q-289), and one least-privilege role per function
 * (REQ-SEC-011).
 */
export class WorkersStack extends SpurStack {
  readonly queues: Record<JobQueueName, Queue>;
  /** CR-044: files above the Lambda cap; an EventBridge Pipe starts one Fargate task per message. */
  readonly largeQueue: Queue;
  readonly deadLetterQueues: Record<DeadLetterQueueName, Queue>;
  /** CR-092: event webhook deliveries, consumed only by `job-webhook` (WP-813). */
  readonly webhookQueue: Queue;
  readonly functions: Record<FunctionKey, SpurFunction>;
  /** The `aws` adapter environment every function gets; WP-602b gives the API the same. */
  readonly adapterEnvironment: WorkersEnvironment;
  readonly pollScheduleGroupName: string;
  /** EventBridge Scheduler's role for poll ticks; the API passes it (`iam:PassRole`, WP-602b). */
  readonly pollSchedulerRole: Role;
  private readonly key: IKey;
  private readonly tableArn: string;
  private readonly bucketArn: string;

  constructor(scope: Construct, id: string, props: WorkersStackProps) {
    super(scope, id, props);
    const { config } = props;
    const env = config.envName;
    // By ARN, as in the data stack: grants go into these roles' policies, never the key policy.
    this.key = Key.fromKeyArn(this, 'EnvironmentKey', props.key.keyArn);
    this.tableArn = props.trackingTable.tableArn;
    this.bucketArn = props.payloadBucket.bucketArn;
    const sizes = config.functions;

    // Queues, each visible for six times its consumer's timeout.
    const consumerSizes: Record<JobQueueName, FunctionSize> = {
      ingest: sizes.pollChannel,
      process: sizes.process,
      flush: sizes.flush,
      deliver: sizes.deliver,
    };
    const dlq = (name: string) =>
      this.encryptedQueue(`${pascal(name)}Dlq`, {
        queueName: `spur-${env}-${name}-dlq`,
        retentionPeriod: DLQ_RETENTION,
      });
    const deadLetterQueues = {
      indexer: dlq('indexer'),
      large: dlq('large'),
      webhook: dlq('webhook'),
    } as Record<DeadLetterQueueName, Queue>;
    const queues = {} as Record<JobQueueName, Queue>;
    for (const name of JOB_QUEUES) {
      deadLetterQueues[name] = dlq(name);
      queues[name] = this.encryptedQueue(`${pascal(name)}Queue`, {
        queueName: `spur-${env}-${name}`,
        visibilityTimeout: Duration.seconds(
          VISIBILITY_TIMEOUT_FACTOR * consumerSizes[name].timeoutSeconds,
        ),
        deadLetterQueue: { queue: deadLetterQueues[name], maxReceiveCount: MAX_RECEIVE_COUNT },
      });
    }
    this.queues = queues;
    this.largeQueue = this.encryptedQueue('LargeQueue', {
      queueName: `spur-${env}-large`,
      visibilityTimeout: LARGE_VISIBILITY_TIMEOUT,
      deadLetterQueue: { queue: deadLetterQueues.large, maxReceiveCount: MAX_RECEIVE_COUNT },
    });
    this.deadLetterQueues = deadLetterQueues;
    // WP-813: retries are new messages with a delay, so in normal operation nothing is received
    // five times; a message reaches the DLQ only when its handler keeps failing.
    this.webhookQueue = this.encryptedQueue('WebhookQueue', {
      queueName: `spur-${env}-webhook`,
      visibilityTimeout: Duration.seconds(VISIBILITY_TIMEOUT_FACTOR * sizes.webhook.timeoutSeconds),
      deadLetterQueue: { queue: deadLetterQueues.webhook, maxReceiveCount: MAX_RECEIVE_COUNT },
    });

    // The poll schedule group, and the role its schedules send ticks with (Q-289, AC8).
    const pollGroup = new CfnScheduleGroup(this, 'PollScheduleGroup', {
      name: `spur-${env}-polls`,
    });
    this.pollScheduleGroupName = pollGroup.ref;
    this.pollSchedulerRole = this.schedulerRole(
      'PollSchedulerRole',
      `spur-${env}-poll-scheduler`,
      `spur-${env}-polls`,
    );
    this.pollSchedulerRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['sqs:SendMessage'],
        resources: [queues.ingest.queueArn],
      }),
    );
    this.grantKey(this.pollSchedulerRole, { decrypt: ['sqs'], generate: ['sqs'] });

    // The environment of the `aws` adapter set (WP-604b), the same for every function.
    this.adapterEnvironment = {
      SPUR_RUNTIME: 'aws',
      SPUR_AWS_REGION: config.region,
      SPUR_S3_BUCKET: props.payloadBucket.bucketName,
      SPUR_SQS_INGEST_URL: queues.ingest.queueUrl,
      SPUR_SQS_PROCESS_URL: queues.process.queueUrl,
      SPUR_SQS_FLUSH_URL: queues.flush.queueUrl,
      SPUR_SQS_DELIVER_URL: queues.deliver.queueUrl,
      // Q-800: on every function, which turns the large-file path on (`awsFileLimits`).
      SPUR_SQS_LARGE_URL: this.largeQueue.queueUrl,
      // CR-044: the same large-file cap wherever a file is received, routed or run (Q-917).
      SPUR_LARGE_FILE_MAX_BYTES: String(config.largeFiles.maxFileBytes),
      // CR-092: the indexer sends here (WP-812), the API sends test events, job-webhook retries.
      SPUR_SQS_WEBHOOK_URL: this.webhookQueue.queueUrl,
      SPUR_SQS_INGEST_ARN: queues.ingest.queueArn,
      SPUR_DYNAMODB_TABLE: props.trackingTable.tableName,
      SPUR_OPENSEARCH_URL: `https://${props.search.domain.domainEndpoint}`,
      SPUR_SECRETS_PREFIX: secretNames(env).channelPrefix,
      SPUR_ALERT_SECRETS_PREFIX: secretNames(env).alertPrefix,
      SPUR_WEBHOOK_SECRETS_PREFIX: secretNames(env).webhookPrefix,
      SPUR_SECRETS_KMS_KEY_ID: this.key.keyArn,
      SPUR_SCHEDULE_GROUP: this.pollScheduleGroupName,
      SPUR_SCHEDULER_ROLE_ARN: this.pollSchedulerRole.roleArn,
      SPUR_SES_SENDER: config.mailSender,
      // WP-603b, Q-730: the user pool's issuer and the console client, which the API checks.
      SPUR_OIDC_ISSUER: props.auth.issuer,
      SPUR_OIDC_AUDIENCE: props.auth.clientId,
      // WP-819, CR-094: tokens of the MCP app client are MCP requests, whatever headers they send.
      ...(props.auth.mcpClientId === undefined
        ? {}
        : { SPUR_MCP_CLIENT_IDS: props.auth.mcpClientId }),
      ...(config.channelAllowedNetworks.length === 0
        ? {}
        : { SPUR_CHANNEL_ALLOWED_NETWORKS: config.channelAllowedNetworks.join(',') }),
    };

    // Functions: three in the channel subnets behind the fixed egress addresses (section 4).
    const channelVpc = {
      vpc: props.vpc,
      subnetGroupName: SUBNET_GROUPS.channel,
      securityGroups: [props.channelSecurityGroup],
    };
    const make = (
      key: FunctionKey,
      name: string,
      description: string,
      extra: { vpc?: typeof channelVpc; reservedConcurrency?: number } = {},
    ) =>
      new SpurFunction(this, pascal(key), {
        config,
        name,
        description,
        entry: FUNCTION_ENTRIES[key],
        code: props.functionCode,
        size: sizes[key],
        environment: this.adapterEnvironment,
        ...extra,
      });
    const functions: Record<FunctionKey, SpurFunction> = {
      pollChannel: make('pollChannel', 'poll-channel', 'Polls inbound channels (ingest queue)', {
        vpc: channelVpc,
        reservedConcurrency: sizes.pollChannel.reservedConcurrency,
      }),
      process: make('process', 'job-process', 'Parses and translates documents'),
      flush: make('flush', 'job-flush', 'Envelopes merged batches'),
      deliver: make('deliver', 'job-deliver', 'Delivers files to partners', {
        vpc: channelVpc,
        reservedConcurrency: sizes.deliver.reservedConcurrency,
      }),
      housekeeping: make('housekeeping', 'housekeeping', 'Sweeps and safety nets (section 16)'),
      indexer: make('indexer', 'indexer', 'Tracking table stream to OpenSearch'),
      // Q-725: the API's connection test connects from here, behind the fixed egress addresses.
      channelTest: make('channelTest', 'channel-test', 'Channel connection test (Q-725)', {
        vpc: channelVpc,
      }),
      // WP-813: behind the fixed egress addresses, like partner deliveries (REQ-ARC-004).
      webhook: make('webhook', 'job-webhook', 'Delivers event webhooks (webhook queue)', {
        vpc: channelVpc,
        reservedConcurrency: sizes.webhook.reservedConcurrency,
      }),
    };
    this.functions = functions;

    // Queue consumers: batch size 10 with partial batch responses (section 4, NFR-09).
    const consumers: Record<JobQueueName, SpurFunction> = {
      ingest: functions.pollChannel,
      process: functions.process,
      flush: functions.flush,
      deliver: functions.deliver,
    };
    // Functions with reserved concurrency also cap their pollers: a throttled batch would still
    // count as a receive and reach the DLQ without failing (Lambda's maximum concurrency).
    const maxConcurrency: Partial<Record<JobQueueName, number>> = {
      ingest: Math.min(sizes.pollChannel.reservedConcurrency, MAX_SQS_CONCURRENCY),
      deliver: Math.min(sizes.deliver.reservedConcurrency, MAX_SQS_CONCURRENCY),
    };
    for (const name of JOB_QUEUES) {
      const cap = maxConcurrency[name];
      consumers[name].function.addEventSource(
        new SqsEventSource(queues[name], {
          batchSize: SQS_BATCH_SIZE,
          reportBatchItemFailures: true,
          ...(cap === undefined ? {} : { maxConcurrency: cap }),
        }),
      );
    }

    // Engine stages: the table, `t/` objects, the queues each sends to, channel secrets.
    for (const [key, targets] of Object.entries(SENDS_TO)) {
      const role = functions[key as keyof typeof SENDS_TO].role;
      this.grantTable(role, 'all');
      this.grantObjects(role);
      this.grantSecretsRead(role);
      this.grantKey(role, ENGINE_KEY_USE);
      for (const target of targets) this.grantSend(role, queues[target]);
    }
    for (const key of SENDS_TO_LARGE) this.grantSend(functions[key].role, this.largeQueue);
    // `as2` delivery goes through Transfer Family connectors (WP-604b).
    this.grantAs2Send(functions.deliver.role);

    this.largeTask(props, channelVpc);

    // Housekeeping: the table through GSI2, GSI3 and GSI5, and re-sends to every queue.
    const housekeeping = functions.housekeeping;
    this.grantTable(housekeeping.role, HOUSEKEEPING_INDEXES);
    // WP-857: it reads config snapshots to finish poll schedule syncs, hence `s3`.
    this.grantKey(housekeeping.role, { decrypt: ['sqs', 'dynamodb', 's3'], generate: ['sqs'] });
    this.grantSnapshotRead(housekeeping.role);
    this.grantPollSchedules(housekeeping.role);
    for (const name of JOB_QUEUES) this.grantSend(housekeeping.role, queues[name]);
    const housekeepingScheduler = this.schedulerRole(
      'HousekeepingSchedulerRole',
      `spur-${env}-housekeeping-scheduler`,
      DEFAULT_SCHEDULE_GROUP,
    );
    housekeepingScheduler.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['lambda:InvokeFunction'],
        resources: [housekeeping.function.functionArn],
      }),
    );
    const schedule = (id: string, expression: string, kind: 'every15m' | 'daily') =>
      new CfnSchedule(this, id, {
        name: `spur-${env}-housekeeping-${kind}`,
        description: `housekeeping ${kind} (section 16)`,
        scheduleExpression: expression,
        scheduleExpressionTimezone: 'UTC',
        flexibleTimeWindow: { mode: 'OFF' },
        target: {
          arn: housekeeping.function.functionArn,
          roleArn: housekeepingScheduler.roleArn,
          input: JSON.stringify({ kind }),
          retryPolicy: { maximumRetryAttempts: 2, maximumEventAgeInSeconds: 3600 },
        },
      });
    schedule('HousekeepingEvery15m', 'rate(15 minutes)', 'every15m');
    schedule('HousekeepingDaily', 'cron(30 3 * * ? *)', 'daily');

    // Indexer: the table stream to OpenSearch (REQ-SRCH-001); failed batches to its DLQ.
    const streamArn = props.trackingTable.tableStreamArn;
    if (streamArn === undefined) throw new Error('the tracking table has no stream');
    // Imported without its key, so the event source adds no grant to the key policy.
    const stream = Table.fromTableAttributes(this, 'TrackingStream', {
      tableArn: this.tableArn,
      tableStreamArn: streamArn,
    });
    functions.indexer.function.addEventSource(
      new DynamoEventSource(stream, {
        startingPosition: StartingPosition.TRIM_HORIZON,
        batchSize: config.indexerStream.batchSize,
        maxBatchingWindow: Duration.seconds(config.indexerStream.maxBatchingWindowSeconds),
        reportBatchItemFailures: true,
        bisectBatchOnError: true,
        retryAttempts: config.indexerStream.retryAttempts,
        onFailure: new SqsDlq(deadLetterQueues.indexer),
      }),
    );
    // The stream (through DynamoDB) and its on-failure DLQ.
    this.grantKey(functions.indexer.role, {
      decrypt: ['dynamodb', 'sqs', 's3', 'secretsmanager'],
      generate: ['sqs'],
    });
    props.search.grantReadWrite(functions.indexer.role);
    this.grantIndexerAlerts(functions.indexer, config.domains.console, config.mailSender);

    this.grantWebhookDelivery(functions.webhook);
    // CR-092: the indexer derives the events and sends one job per subscription (WP-812).
    this.grantSend(functions.indexer.role, this.webhookQueue);

    // The connection test reads channel secrets only (Q-725).
    this.grantSecretsRead(functions.channelTest.role);
    this.grantKey(functions.channelTest.role, { decrypt: ['secretsmanager'] });

    this.addOutputs();
  }

  /**
   * The large-file path (CR-044, WP-709b): an ECS cluster with no service and no capacity, an arm64
   * Fargate task definition from the worker image in the channel subnets, and an EventBridge Pipe
   * that starts one task per `large` message with its body as `SPUR_JOB` (section 2: nothing runs
   * while no large file waits). The Pipe treats a message as done once the task starts; a failed
   * task is retried by the queued sweep, capped by CR-048's attempt count (Q-800).
   */
  private largeTask(
    props: WorkersStackProps,
    network: { vpc: IVpc; subnetGroupName: string; securityGroups: ISecurityGroup[] },
  ): void {
    const { config } = props;
    const env = config.envName;
    const name = `spur-${env}-large`;
    const size = config.largeFiles.task;
    const cluster = new Cluster(this, 'LargeCluster', { clusterName: name, vpc: network.vpc });

    // The data permissions of `job-process` and `job-deliver` together, and nothing else
    // (REQ-SEC-011): the task runs both stages' handlers.
    const taskRole = new Role(this, 'LargeTaskRole', {
      roleName: `${name}-task`,
      description: `${name}: the large task's role (job-process and job-deliver data access)`,
      assumedBy: this.ecsTasksPrincipal(),
    });
    this.grantTable(taskRole, 'all');
    this.grantObjects(taskRole);
    this.grantSecretsRead(taskRole);
    this.grantKey(taskRole, ENGINE_KEY_USE);
    const sends = new Set<JobQueueName>([...SENDS_TO.process, ...SENDS_TO.deliver]);
    for (const target of JOB_QUEUES.filter((q) => sends.has(q))) {
      this.grantSend(taskRole, this.queues[target]);
    }
    this.grantSend(taskRole, this.largeQueue);
    this.grantAs2Send(taskRole);

    // Pulls the image and writes the log; CDK adds the ECR grants with the image.
    const executionRole = new Role(this, 'LargeExecutionRole', {
      roleName: `${name}-execution`,
      description: `${name}: ECS task execution role (image pull, log)`,
      assumedBy: this.ecsTasksPrincipal(),
    });
    const logGroup = new LogGroup(this, 'LargeLogs', {
      logGroupName: `/aws/ecs/${name}`,
      retention: config.logRetentionDays as RetentionDays,
      removalPolicy: removalPolicyOf(config),
    });

    const taskDefinition = new FargateTaskDefinition(this, 'LargeTask', {
      family: name,
      cpu: size.cpu,
      memoryLimitMiB: size.memoryMiB,
      ephemeralStorageGiB: size.ephemeralStorageGiB,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
      taskRole,
      executionRole,
    });
    taskDefinition.addContainer('Large', {
      containerName: LARGE_TASK_CONTAINER,
      image: props.taskImage(LARGE_TASK_ENTRY),
      essential: true,
      // The task stops (SIGTERM) inside the lease of its job (`LARGE_LEASE_SECONDS`, #346 review).
      command: largeTaskCommand(size.timeoutSeconds),
      // An init process as PID 1, so the SIGTERM from `timeout` reaches node (#386 review).
      linuxParameters: new LinuxParameters(this, 'LargeLinux', {
        initProcessEnabled: LARGE_TASK_INIT_PROCESS,
      }),
      environment: { ...this.adapterEnvironment },
      logging: LogDrivers.awsLogs({ logGroup, streamPrefix: 'large' }),
    });

    // The Pipe: reads `large` one message at a time and runs the task in the channel subnets.
    const pipeArn = `arn:${Aws.PARTITION}:pipes:${this.region}:${this.account}:pipe/${name}`;
    const pipeRole = new Role(this, 'LargePipeRole', {
      roleName: `${name}-pipe`,
      description: `${name}: EventBridge Pipe from the large queue to the large task`,
      assumedBy: new ServicePrincipal('pipes.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': pipeArn },
        },
      }),
    });
    pipeRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'sqs:ReceiveMessage',
          'sqs:DeleteMessage',
          'sqs:ChangeMessageVisibility',
          'sqs:GetQueueAttributes',
        ],
        resources: [this.largeQueue.queueArn],
      }),
    );
    this.grantKey(pipeRole, { decrypt: ['sqs'] });
    pipeRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ecs:RunTask'],
        resources: [taskDefinition.taskDefinitionArn],
        conditions: { ArnEquals: { 'ecs:cluster': cluster.clusterArn } },
      }),
    );
    pipeRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['iam:PassRole'],
        resources: [taskRole.roleArn, executionRole.roleArn],
        conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
      }),
    );
    const subnets = network.vpc.selectSubnets({ subnetGroupName: network.subnetGroupName });
    const pipe = new CfnPipe(this, 'LargePipe', {
      name,
      description: 'Starts one large-file task per large queue message (CR-044)',
      desiredState: 'RUNNING',
      roleArn: pipeRole.roleArn,
      source: this.largeQueue.queueArn,
      sourceParameters: { sqsQueueParameters: { batchSize: 1 } },
      target: cluster.clusterArn,
      targetParameters: {
        ecsTaskParameters: {
          taskDefinitionArn: taskDefinition.taskDefinitionArn,
          launchType: 'FARGATE',
          taskCount: 1,
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: subnets.subnetIds,
              securityGroups: network.securityGroups.map((g) => g.securityGroupId),
              assignPublicIp: 'DISABLED',
            },
          },
          overrides: {
            containerOverrides: [
              {
                name: LARGE_TASK_CONTAINER,
                // Dynamic path parameters of the one SQS record (batch size 1). Q-800
                environment: [
                  { name: 'SPUR_JOB', value: '$.body' },
                  { name: 'SPUR_JOB_RECEIVE_COUNT', value: '$.attributes.ApproximateReceiveCount' },
                ],
              },
            ],
          },
        },
      },
    });
    // The role's policy must exist before the Pipe starts reading.
    pipe.node.addDependency(pipeRole);
  }

  /** ECS tasks of this account only. */
  private ecsTasksPrincipal(): ServicePrincipal {
    return new ServicePrincipal('ecs-tasks.amazonaws.com', {
      conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
    });
  }

  /**
   * WP-813 (REQ-SEC-011): `job-webhook` consumes the `webhook` queue and sends its retries back to
   * it, reads the config pointer and snapshot objects, writes the delivery log's state entries
   * (no index), and only reads the webhook secrets: `GetSecretValue` and `DescribeSecret` under
   * `spur/<env>/webhooks/` (deliverable 6). The API alone writes there.
   */
  private grantWebhookDelivery(webhook: SpurFunction): void {
    const { role } = webhook;
    webhook.function.addEventSource(
      new SqsEventSource(this.webhookQueue, {
        batchSize: SQS_BATCH_SIZE,
        reportBatchItemFailures: true,
        maxConcurrency: Math.min(
          this.config.functions.webhook.reservedConcurrency,
          MAX_SQS_CONCURRENCY,
        ),
      }),
    );
    this.grantSend(role, this.webhookQueue);
    const allow = (actions: string[], resources: string[]) =>
      role.addToPrincipalPolicy(new PolicyStatement({ effect: Effect.ALLOW, actions, resources }));
    allow(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'], [this.tableArn]);
    allow(['s3:GetObject'], [`${this.bucketArn}/t/*/config/*`]);
    const { webhookPrefix } = secretNames(this.config.envName);
    allow(
      ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      [
        `arn:${Aws.PARTITION}:secretsmanager:${this.region}:${this.account}:secret:${webhookPrefix}*`,
      ],
    );
    this.grantKey(role, {
      decrypt: ['dynamodb', 's3', 'secretsmanager', 'sqs'],
      generate: ['sqs'],
    });
  }

  /**
   * CR-092: lets one role, the API's, send test events to the `webhook` queue (WP-813).
   */
  grantWebhookSend(grantee: IGrantable): void {
    grantSend(grantee, this.webhookQueue);
  }

  /** `as2` delivery through Transfer Family connectors (WP-604b). */
  private grantAs2Send(role: IRole): void {
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['transfer:StartFileTransfer', 'transfer:DescribeConnector'],
        resources: [`arn:${Aws.PARTITION}:transfer:${this.region}:${this.account}:connector/*`],
      }),
    );
  }

  /**
   * Q-725, Q-726: lets one role, the API's (WP-602b), invoke the connection test function and
   * nothing else.
   */
  grantChannelTestInvoke(grantee: IGrantable): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['lambda:InvokeFunction'],
        resources: [this.functions.channelTest.function.functionArn],
      }),
    );
  }

  /** A role EventBridge Scheduler assumes only for this account's schedules in `groupName`. */
  private schedulerRole(id: string, roleName: string, groupName: string): Role {
    return new Role(this, id, {
      roleName,
      assumedBy: schedulerPrincipal(this, groupName),
    });
  }

  private encryptedQueue(id: string, props: QueueProps): Queue {
    return encryptedQueue(this, id, this.key.keyArn, props);
  }

  // The grants below are also used by the api stack (WP-602b) for its own roles.
  grantTable(
    role: IRole,
    indexes: 'all' | readonly IndexName[],
    options: { readonly scan?: boolean } = {},
  ): void {
    grantTable(role, this.tableArn, indexes, options);
  }

  grantObjects(role: IRole): void {
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: OBJECT_ACTIONS,
        resources: [`${this.bucketArn}/t/*`],
      }),
    );
  }

  /** Config snapshots (`t/<tenantId>/config/`), read only (WP-857). */
  private grantSnapshotRead(role: IRole): void {
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject'],
        resources: [`${this.bucketArn}/t/*/config/*`],
      }),
    );
  }

  /** Q-289: poll schedules in the poll group only, sent with the poll scheduler role only. */
  grantPollSchedules(role: IRole): void {
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'scheduler:CreateSchedule',
          'scheduler:UpdateSchedule',
          'scheduler:DeleteSchedule',
        ],
        resources: [
          `arn:${Aws.PARTITION}:scheduler:${this.region}:${this.account}:schedule/spur-${this.config.envName}-polls/*`,
        ],
      }),
    );
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['iam:PassRole'],
        resources: [this.pollSchedulerRole.roleArn],
        conditions: { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } },
      }),
    );
  }

  grantSend(role: IRole, queue: Queue): void {
    grantSend(role, queue);
  }

  grantSecretsRead(role: IRole): void {
    const { channelPrefix } = secretNames(this.config.envName);
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          `arn:${Aws.PARTITION}:secretsmanager:${this.region}:${this.account}:secret:${channelPrefix}*`,
        ],
      }),
    );
  }

  /**
   * CR-042 tenant alerts in the indexer (WP-713): the throttle state and config pointer items
   * (no index), snapshot objects, alert webhook secrets read under `spur/<env>/alerts/` only
   * (Q-806), and email from the deployment's sender address only.
   */
  private grantIndexerAlerts(indexer: SpurFunction, consoleHost: string, sender: string): void {
    const { role } = indexer;
    indexer.function.addEnvironment('SPUR_CONSOLE_URL', `https://${consoleHost}`);
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [this.tableArn],
      }),
    );
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject'],
        resources: [`${this.bucketArn}/t/*/config/*`],
      }),
    );
    const { alertPrefix } = secretNames(this.config.envName);
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          `arn:${Aws.PARTITION}:secretsmanager:${this.region}:${this.account}:secret:${alertPrefix}*`,
        ],
      }),
    );
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ses:SendEmail'],
        resources: [`arn:${Aws.PARTITION}:ses:${this.region}:${this.account}:identity/*`],
        conditions: { StringEquals: { 'ses:FromAddress': sender } },
      }),
    );
  }

  grantKey(role: IRole, use: KeyUse): void {
    grantKey(role, { keyArn: this.key.keyArn, region: this.region }, use);
  }

  /** Queue URLs and ARNs, DLQ ARNs and function names, for WP-602b and WP-605 alarms. */
  private addOutputs(): void {
    const env = this.config.envName;
    const output = (id: string, value: string, description: string, name: string) =>
      new CfnOutput(this, id, { value, description, exportName: `spur-${env}-${name}` });
    for (const [name, queue] of [
      ...JOB_QUEUES.map((q) => [q, this.queues[q]] as const),
      ['large', this.largeQueue] as const,
      ['webhook', this.webhookQueue] as const,
    ]) {
      output(`${pascal(name)}QueueUrl`, queue.queueUrl, `${name} queue URL`, `${name}-queue-url`);
      output(`${pascal(name)}QueueArn`, queue.queueArn, `${name} queue ARN`, `${name}-queue-arn`);
    }
    for (const [name, queue] of Object.entries(this.deadLetterQueues)) {
      output(`${pascal(name)}DlqArn`, queue.queueArn, `${name} DLQ ARN`, `${name}-dlq-arn`);
    }
    for (const fn of Object.values(this.functions)) {
      const short = fn.functionName.slice(`spur-${env}-`.length);
      output(
        `${pascal(short)}FunctionName`,
        fn.function.functionName,
        `${short} function name`,
        `${short}-function-name`,
      );
    }
    output(
      'ChannelTestFunctionArn',
      this.functions.channelTest.function.functionArn,
      'Connection test function, SPUR_CHANNEL_TEST_FUNCTION for the API (Q-725)',
      'channel-test-function-arn',
    );
    output(
      'PollScheduleGroupName',
      this.pollScheduleGroupName,
      'Poll schedule group',
      'poll-schedule-group',
    );
    output(
      'PollSchedulerRoleArn',
      this.pollSchedulerRole.roleArn,
      'Poll scheduler role (SPUR_SCHEDULER_ROLE_ARN)',
      'poll-scheduler-role-arn',
    );
  }
}
