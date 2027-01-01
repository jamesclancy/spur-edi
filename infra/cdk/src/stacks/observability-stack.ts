import type { MetricName } from '@spur/engine';
import { TRACKING_TABLE } from '@spur/tracking';
import { Aws, Duration, Tags } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import {
  Alarm,
  ComparisonOperator,
  Dashboard,
  GraphWidget,
  type IMetric,
  LogQueryWidget,
  MathExpression,
  Metric,
  TreatMissingData,
} from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { Effect, PolicyDocument, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { type IKey, Key } from 'aws-cdk-lib/aws-kms';
import { Topic, TopicPolicy } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { alarmTopicName, inboundEventsDlqName, SpurStack, type SpurStackProps } from './common.ts';
import { MCP_STAGE } from './mcp-stack.ts';
import { JOB_QUEUES } from './workers-stack.ts';

/** The section 16 alarms, by the `spur:alarm-id` tag that names their runbook. */
export const ALARM_IDS = [
  'dlq-messages',
  'queue-oldest-message',
  'error-rate',
  'channel-poll-failures',
  'ack-overdue',
  'dynamodb-throttling',
  'indexer-iterator-age',
  'opensearch-cluster-health',
  'aurora-capacity-max',
  'queued-resent',
  'eventbridge-delivery-failed',
  // WP-820: the hosted MCP server's alarms, only when it is on; one runbook, a section each.
  'mcp-server',
  'identity-provider-reconcile',
] as const;
export type AlarmId = (typeof ALARM_IDS)[number];

/** The queues with an oldest-message alarm: the job queues and `webhook` (WP-813). */
const AGED_QUEUES = [...JOB_QUEUES, 'webhook'] as const;

/** Section 16: the oldest queue message over 5 minutes (Q-702: SQS's own metric). */
export const OLDEST_MESSAGE_SECONDS = 300;
/** REQ-SRCH-001: the Streams iterator age over 60 seconds (Lambda reports milliseconds). */
export const ITERATOR_AGE_MS = 60_000;
/** Section 16: error rate over 5% in 15 minutes. */
export const ERROR_RATE_PERCENT = 5;
export const ERROR_RATE_WINDOW = Duration.minutes(15);
/** WP-810b: reconcile errors are summed over 15 minutes. */
export const RECONCILE_ERROR_WINDOW = Duration.minutes(15);
/** REQ-CH-011: three failed polls. */
export const CHANNEL_POLL_FAILURES = 3;

/** Alarm ids whose runbook has a section per alarm, headed by the alarm's name without `spur-<env>-`. */
export const SECTIONED_RUNBOOKS: ReadonlySet<AlarmId> = new Set<AlarmId>(['mcp-server']);

/** WP-820: API Gateway 5xx answers of the MCP route in one period that raise its alarm. */
export const MCP_5XX_THRESHOLD = 5;

/** WP-820: the hosted MCP server's alarms, by the suffix that names their runbook section. */
export const MCP_ALARM_SUFFIXES = ['error-rate', '5xx', 'throttles'] as const;

type Dims = Record<string, string>;

/** The application's metric namespace (section 16, `packages/engine/src/metrics.ts`). */
const NAMESPACE = 'Spur';

/**
 * Alarms whose metric the target always reports while it exists, so a missing metric means a
 * wrong name or a broken target: they show INSUFFICIENT_DATA rather than OK. SQS reports a queue
 * while it is active (any message or any call in the last six hours), so an idle DLQ also shows
 * INSUFFICIENT_DATA; a message arriving makes it active and the alarm fires.
 */
const MISSING_MEANS_BROKEN: ReadonlySet<AlarmId> = new Set<AlarmId>([
  'dlq-messages',
  'queue-oldest-message',
  'opensearch-cluster-health',
  'aurora-capacity-max',
]);

/** The emitted `Spur` metrics, with the statistics the dashboard shows. */
const DASHBOARD_METRICS: readonly [MetricName, readonly ('SUM' | 'AVG' | 'MAX')[]][] = [
  ['FilesReceived', ['SUM']],
  ['DocumentsParsed', ['SUM']],
  ['DocumentsTranslated', ['SUM']],
  ['FilesSent', ['SUM']],
  ['Errors', ['SUM']],
  ['AckOverdue', ['SUM']],
  ['ChannelPollFailures', ['SUM']],
  ['QueuedResent', ['SUM']],
  // CR-042: tenant alert notifications that failed after their retry.
  ['AlertDeliveryFailures', ['SUM']],
  // CR-092: webhook jobs the indexer could not send (WP-812); the queue alarms cover delivery.
  ['WebhookEnqueueFailed', ['SUM']],
  ['WebhookEventsDropped', ['SUM']],
  // WP-821: synchronous validate and translate calls (REQ-API-015).
  ['SyncCalls', ['SUM']],
  ['StageDurationMs', ['AVG', 'MAX']],
  ['MappingDurationMs', ['AVG', 'MAX']],
  ['SyncDurationMs', ['AVG', 'MAX']],
  // NFR-05: index freshness.
  ['IndexLagSeconds', ['AVG', 'MAX']],
];

/**
 * A Metrics Insights query over every dimension set of one `Spur` metric. The code emits them
 * with dimensions (`Stage`, `Code`, `ChannelType`, ...) whose values are open-ended, so a plain
 * metric cannot sum them and alarms cannot use SEARCH (Q-810).
 */
const insights = (name: MetricName, period: Duration, stat: 'SUM' | 'AVG' | 'MAX' = 'SUM') =>
  new MathExpression({
    expression: `SELECT ${stat}(${name}) FROM "${NAMESPACE}"`,
    usingMetrics: {},
    period,
    label: `${name} ${stat.toLowerCase()}`,
  });

export interface ObservabilityStackProps extends SpurStackProps {
  readonly key: IKey;
  /** Every function the app names (`spur-<env>-*`), for the dashboard's Lambda panels. */
  readonly functionNames: readonly string[];
  /** The OpenSearch domain's name, from the search stack (a plain string, not an import). */
  readonly searchDomainName: string;
}

/**
 * Operator alarms, their topic and the dashboard (WP-605, section 16). Resources are named by
 * the other stacks' fixed names, passed as plain strings where the stacks expose them, never
 * imported, so this stack adds no deploy order beyond the key. `test/alarm-targets.test.ts`
 * checks every watched name against the synthesized stacks. Every alarm carries `spur:alarm-id`, which names its runbook in
 * `docs/runbooks/`.
 */
export class ObservabilityStack extends SpurStack {
  readonly topic: Topic;
  private readonly period: Duration;
  private readonly envName: string;
  private readonly functionNames: readonly string[];
  private readonly domain: Dims;

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { config } = props;
    const env = config.envName;
    this.envName = env;
    this.functionNames = props.functionNames;
    this.domain = { DomainName: props.searchDomainName, ClientId: this.account };
    this.period = Duration.seconds(config.observability.periodSeconds);

    // AC7: encrypted with the environment key; only this account's alarms may publish.
    this.topic = new Topic(this, 'AlarmTopic', {
      topicName: alarmTopicName(env),
      displayName: `spur ${env} alarms`,
      masterKey: Key.fromKeyArn(this, 'EnvironmentKey', props.key.keyArn),
    });
    const budget = config.cost.monthlyBudgetUsd;
    new TopicPolicy(this, 'AlarmTopicPolicy', {
      topics: [this.topic],
      policyDocument: new PolicyDocument({
        statements: [
          ...(budget === undefined ? [] : [this.budgetPublishStatement()]),
          new PolicyStatement({
            effect: Effect.ALLOW,
            principals: [new ServicePrincipal('cloudwatch.amazonaws.com')],
            actions: ['sns:Publish'],
            resources: [this.topic.topicArn],
            conditions: {
              StringEquals: { 'aws:SourceAccount': this.account },
              ArnLike: {
                'aws:SourceArn': `arn:${Aws.PARTITION}:cloudwatch:${this.region}:${this.account}:alarm:spur-${env}-*`,
              },
            },
          }),
        ],
      }),
    });
    for (const address of config.observability.alarmEmails) {
      this.topic.addSubscription(new EmailSubscription(address));
    }

    if (budget !== undefined) this.createBudget(budget);
    this.createAlarms(config.database.maxCapacity, config.observability.channelPollWindowSeconds);
    if (config.mcp.enabled) this.createMcpAlarms();
    this.createDashboard();
  }

  /** AWS Budgets may publish this account's budget alerts to the topic (NFR-10). */
  private budgetPublishStatement(): PolicyStatement {
    return new PolicyStatement({
      effect: Effect.ALLOW,
      principals: [new ServicePrincipal('budgets.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [this.topic.topicArn],
      conditions: {
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': `arn:${Aws.PARTITION}:budgets::${this.account}:budget/*` },
      },
    });
  }

  /**
   * NFR-10 (WP-608c): the monthly cost of resources tagged with this environment, alarmed on the
   * topic when the actual or forecast cost passes the configured amount. G6 fixes the amount.
   */
  private createBudget(monthlyUsd: number): void {
    const notify = (notificationType: 'ACTUAL' | 'FORECASTED') => ({
      notification: {
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold: 100,
        thresholdType: 'PERCENTAGE',
      },
      subscribers: [{ subscriptionType: 'SNS', address: this.topic.topicArn }],
    });
    new CfnBudget(this, 'CostBudget', {
      budget: {
        budgetName: this.name('monthly-cost'),
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: monthlyUsd, unit: 'USD' },
        // The `spur:env` cost allocation tag, once activated (G6 checklist).
        costFilters: { TagKeyValue: [`user:spur:env$${this.envName}`] },
      },
      notificationsWithSubscribers: [notify('ACTUAL'), notify('FORECASTED')],
    });
  }

  private name(short: string): string {
    return `spur-${this.envName}-${short}`;
  }

  private alarm(
    alarmId: AlarmId,
    suffix: string | undefined,
    metric: IMetric,
    threshold: number,
    operator: ComparisonOperator,
    what: string,
  ): Alarm {
    const alarmName = this.name(suffix === undefined ? alarmId : `${alarmId}-${suffix}`);
    const alarm = new Alarm(this, `Alarm-${alarmName}`, {
      alarmName,
      alarmDescription: `${what}. Runbook: docs/runbooks/${alarmId}.md${
        // WP-820: one runbook with a section per alarm, linked by its heading's anchor.
        SECTIONED_RUNBOOKS.has(alarmId) ? `#${alarmName.slice(`spur-${this.envName}-`.length)}` : ''
      }`,
      metric,
      threshold,
      comparisonOperator: operator,
      evaluationPeriods: 1,
      treatMissingData: MISSING_MEANS_BROKEN.has(alarmId)
        ? TreatMissingData.MISSING
        : TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new SnsAction(this.topic));
    Tags.of(alarm).add('spur:alarm-id', alarmId);
    return alarm;
  }

  private metric(ns: string, metricName: string, dims: Dims, statistic: string): Metric {
    return new Metric({
      namespace: ns,
      metricName,
      dimensionsMap: dims,
      statistic,
      period: this.period,
    });
  }

  private max(ns: string, metricName: string, dims: Dims): Metric {
    return this.metric(ns, metricName, dims, 'Maximum');
  }

  private sum(ns: string, metricName: string, dims: Dims): Metric {
    return this.metric(ns, metricName, dims, 'Sum');
  }

  /** The sum of `metrics`, missing points as zero. */
  private total(label: string, metrics: Record<string, IMetric>): MathExpression {
    const expression = Object.keys(metrics)
      .map((id) => `FILL(${id}, 0)`)
      .join(' + ');
    return new MathExpression({ expression, usingMetrics: metrics, period: this.period, label });
  }

  /**
   * The queues with a DLQ alarm: the job queues', the `large` queue's (WP-709b), the indexer's, the
   * analytics forwarder's (WP-609) and the edge's (section 4).
   */
  private deadLetterQueues(): string[] {
    return [
      ...JOB_QUEUES.map((q) => this.name(`${q}-dlq`)),
      // CR-044: a `large` message whose task could not be started five times (WP-709b).
      this.name('large-dlq'),
      // WP-813: an event webhook job whose handler kept failing (not a receiver's failure).
      this.name('webhook-dlq'),
      this.name('indexer-dlq'),
      this.name('analytics-dlq'),
      this.name('job-ingest-dlq'),
      inboundEventsDlqName(this.envName),
    ];
  }

  private createAlarms(maxCapacity: number, pollWindowSeconds: number): void {
    const GT = ComparisonOperator.GREATER_THAN_THRESHOLD;
    const GTE = ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;

    // AC2: any message in any DLQ.
    for (const queue of this.deadLetterQueues()) {
      const visible = this.max('AWS/SQS', 'ApproximateNumberOfMessagesVisible', {
        QueueName: queue,
      });
      const short = queue.slice(`spur-${this.envName}-`.length);
      this.alarm('dlq-messages', short, visible, 0, GT, `A message is in ${queue}`);
    }

    // Q-702: the oldest message of each job queue, and the webhook queue's (WP-813), over five
    // minutes.
    for (const queue of AGED_QUEUES) {
      const age = this.max('AWS/SQS', 'ApproximateAgeOfOldestMessage', {
        QueueName: this.name(queue),
      });
      this.alarm('queue-oldest-message', queue, age, OLDEST_MESSAGE_SECONDS, GT, `${queue} behind`);
    }

    // Errors / (FilesReceived + DocumentsParsed), in percent, over 15 minutes.
    const errorRate = new MathExpression({
      expression: '100 * FILL(errors, 0) / (FILL(received, 0) + FILL(parsed, 0))',
      usingMetrics: {
        errors: insights('Errors', ERROR_RATE_WINDOW),
        received: insights('FilesReceived', ERROR_RATE_WINDOW),
        parsed: insights('DocumentsParsed', ERROR_RATE_WINDOW),
      },
      period: ERROR_RATE_WINDOW,
      label: 'Error rate (%)',
    });
    this.alarm('error-rate', undefined, errorRate, ERROR_RATE_PERCENT, GT, 'Error rate over 5%');

    // REQ-CH-011, Q-810: the metric has no channel dimension, so three failures of any
    // channels within the window raise it.
    const polls = insights('ChannelPollFailures', Duration.seconds(pollWindowSeconds));
    this.alarm(
      'channel-poll-failures',
      undefined,
      polls,
      CHANNEL_POLL_FAILURES,
      GTE,
      'Polls failing',
    );

    const spur = (name: MetricName) => this.sum(NAMESPACE, name, {});
    this.alarm('ack-overdue', undefined, spur('AckOverdue'), 0, GT, 'Acknowledgements overdue');
    // CR-035: any item re-sent by the queued safety net.
    this.alarm('queued-resent', undefined, spur('QueuedResent'), 0, GT, 'Queued items re-sent');

    // DynamoDB throttling on the table and on each index (taken from TRACKING_TABLE).
    const table = this.name('tracking');
    const targets: [string, Dims][] = [
      ['table', { TableName: table }],
      ...TRACKING_TABLE.indexes.map((index): [string, Dims] => [
        index.name.toLowerCase(),
        { TableName: table, GlobalSecondaryIndexName: index.name },
      ]),
    ];
    for (const [suffix, dims] of targets) {
      const throttles = this.total('Throttle events', {
        reads: this.sum('AWS/DynamoDB', 'ReadThrottleEvents', dims),
        writes: this.sum('AWS/DynamoDB', 'WriteThrottleEvents', dims),
      });
      this.alarm('dynamodb-throttling', suffix, throttles, 0, GT, `${table} ${suffix} throttled`);
    }

    // REQ-SRCH-001.
    const iteratorAge = this.max('AWS/Lambda', 'IteratorAge', {
      FunctionName: this.name('indexer'),
    });
    this.alarm('indexer-iterator-age', undefined, iteratorAge, ITERATOR_AGE_MS, GT, 'Index lag');

    // OpenSearch: yellow or red.
    const domain = this.domain;
    const health = new MathExpression({
      // No FILL: with both metrics absent (domain gone or unreachable) there is no data point,
      // so the alarm goes to INSUFFICIENT_DATA instead of reading 0 and staying OK.
      expression: 'MAX([yellow, red])',
      usingMetrics: {
        yellow: this.max('AWS/ES', 'ClusterStatus.yellow', domain),
        red: this.max('AWS/ES', 'ClusterStatus.red', domain),
      },
      period: this.period,
      label: 'Not green',
    });
    this.alarm('opensearch-cluster-health', undefined, health, 1, GTE, 'Search not green');

    // Aurora at its configured maximum ACU.
    const cluster = { DBClusterIdentifier: this.name('db') };
    const capacity = this.max('AWS/RDS', 'ServerlessDatabaseCapacity', cluster);
    this.alarm('aurora-capacity-max', undefined, capacity, maxCapacity, GTE, 'Aurora at max ACU');

    // Events EventBridge gave up on: the inbound rules' targets and Scheduler's schedules
    // (poll ticks in the poll group, housekeeping in `default`).
    const rule = (name: string) => this.sum('AWS/Events', 'FailedInvocations', { RuleName: name });
    const group = (name: string) =>
      this.sum('AWS/Scheduler', 'InvocationDroppedCount', { ScheduleGroup: name });
    // WP-810b: the auth-stack rule; its backstop schedule is in `default`.
    const failed = this.total('Failed deliveries', {
      objects: rule(this.name('inbox-object-created')),
      // WP-844: the AS2 rule exists only with a Transfer Family server.
      ...(this.config.inbound.transfer === undefined
        ? {}
        : { as2: rule(this.name('transfer-as2-events')) }),
      auth: rule(this.name('auth-stack-updated')),
      polls: group(this.name('polls')),
      other: group('default'),
    });
    this.alarm('eventbridge-delivery-failed', undefined, failed, 0, GT, 'EventBridge gave up');

    // WP-810b (Q-1067c): a reconcile that failed leaves tenant SSO off for some tenants. Errors
    // over 15 minutes, which spans one backstop run (SPEC-Q-1083).
    const reconcileErrors = new Metric({
      namespace: 'AWS/Lambda',
      metricName: 'Errors',
      dimensionsMap: { FunctionName: this.name('provider-reconcile') },
      statistic: 'Sum',
      period: RECONCILE_ERROR_WINDOW,
    });
    this.alarm(
      'identity-provider-reconcile',
      undefined,
      reconcileErrors,
      0,
      GT,
      'Identity provider reconcile failed',
    );
  }

  /**
   * WP-820 deliverable 3: the hosted MCP server's function error rate, its route's 5xx answers and
   * the function's throttles, each with a section in `docs/runbooks/mcp-server.md`. Named by the
   * MCP stack's fixed names (`spur-<env>-mcp` for the function and the REST API).
   */
  private createMcpAlarms(): void {
    const GT = ComparisonOperator.GREATER_THAN_THRESHOLD;
    const GTE = ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
    const fn = { FunctionName: this.name('mcp') };
    const lambda = (metricName: string, period: Duration) =>
      new Metric({
        namespace: 'AWS/Lambda',
        metricName,
        dimensionsMap: fn,
        statistic: 'Sum',
        period,
      });
    const errorRate = new MathExpression({
      expression: 'IF(invocations > 0, 100 * FILL(errors, 0) / invocations, 0)',
      usingMetrics: {
        errors: lambda('Errors', ERROR_RATE_WINDOW),
        invocations: lambda('Invocations', ERROR_RATE_WINDOW),
      },
      period: ERROR_RATE_WINDOW,
      label: 'MCP server error rate (%)',
    });
    const [rate, fivexx, throttles] = MCP_ALARM_SUFFIXES;
    this.alarm('mcp-server', rate, errorRate, ERROR_RATE_PERCENT, GT, 'MCP server errors over 5%');
    const route = { ApiName: this.name('mcp'), Stage: MCP_STAGE };
    const errors5xx = this.sum('AWS/ApiGateway', '5XXError', route);
    this.alarm('mcp-server', fivexx, errors5xx, MCP_5XX_THRESHOLD, GTE, 'MCP route 5xx answers');
    const throttled = this.sum('AWS/Lambda', 'Throttles', fn);
    this.alarm('mcp-server', throttles, throttled, 0, GT, 'MCP server throttled');
  }

  /** AC6: the section 16 metrics and the health of every service the pipeline runs on. */
  private createDashboard(): void {
    const width = 8;
    const graph = (title: string, left: IMetric[]) =>
      new GraphWidget({ title, left, width, height: 6 });
    const lambda = (metricName: string, statistic: string) =>
      this.functionNames.map((fn) =>
        this.metric('AWS/Lambda', metricName, { FunctionName: fn }, statistic),
      );
    const queues = (metricName: string, names: string[]) =>
      names.map((q) => this.max('AWS/SQS', metricName, { QueueName: q }));
    const table = { TableName: this.name('tracking') };
    const domain = this.domain;
    const cluster = { DBClusterIdentifier: this.name('db') };

    const dashboard = new Dashboard(this, 'Dashboard', { dashboardName: `spur-${this.envName}` });
    dashboard.addWidgets(
      ...DASHBOARD_METRICS.map(([name, stats]) =>
        graph(
          name,
          stats.map((stat) => insights(name, this.period, stat)),
        ),
      ),
    );
    dashboard.addWidgets(
      graph(
        'Queue age: oldest message (s)',
        queues(
          'ApproximateAgeOfOldestMessage',
          AGED_QUEUES.map((q) => this.name(q)),
        ),
      ),
      graph('DLQ messages', queues('ApproximateNumberOfMessagesVisible', this.deadLetterQueues())),
      new LogQueryWidget({
        title: 'api Init Duration (NFR-11: p95 under 1.5 s)',
        logGroupNames: [`/aws/lambda/${this.name('api')}`],
        queryLines: [
          'filter @type = "REPORT" and ispresent(@initDuration)',
          'stats count() as coldStarts, pct(@initDuration, 95) as p95Ms, max(@initDuration) as maxMs by bin(1h)',
        ],
        width,
        height: 6,
      }),
    );
    dashboard.addWidgets(
      graph('Lambda errors', lambda('Errors', 'Sum')),
      graph('Lambda throttles', lambda('Throttles', 'Sum')),
      graph('Lambda duration p95 (ms)', lambda('Duration', 'p95')),
    );
    const writeUnits = this.sum('AWS/DynamoDB', 'ConsumedWriteCapacityUnits', table);
    dashboard.addWidgets(
      graph('DynamoDB consumed capacity', [
        this.sum('AWS/DynamoDB', 'ConsumedReadCapacityUnits', table),
        writeUnits,
      ]),
      // Q-702: write units over parsed documents in the same period.
      graph('WriteUnitsPerDocument', [
        new MathExpression({
          expression: 'wcu / parsed',
          usingMetrics: { wcu: writeUnits, parsed: insights('DocumentsParsed', this.period) },
          period: this.period,
          label: 'WriteUnitsPerDocument',
        }),
      ]),
      graph('OpenSearch cluster status', [
        this.metric('AWS/ES', 'ClusterStatus.green', domain, 'Minimum'),
        this.max('AWS/ES', 'ClusterStatus.yellow', domain),
        this.max('AWS/ES', 'ClusterStatus.red', domain),
        this.max('AWS/ES', 'CPUUtilization', domain),
      ]),
      graph('Aurora capacity and connections', [
        this.max('AWS/RDS', 'ServerlessDatabaseCapacity', cluster),
        this.max('AWS/RDS', 'ACUUtilization', cluster),
        this.max('AWS/RDS', 'DatabaseConnections', cluster),
      ]),
    );
  }
}
