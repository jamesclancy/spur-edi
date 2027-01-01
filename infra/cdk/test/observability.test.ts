import { readFileSync } from 'node:fs';
import { METRIC_UNITS } from '@spur/engine';
import { TRACKING_TABLE } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import { JOB_QUEUES } from '../src/stacks/workers-stack.ts';
import { DUMMY_ACCOUNTS, ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Props = Record<string, unknown>;
type Resource = { Properties: Props };
type Dimension = { Name: string; Value: unknown };
type MetricQuery = {
  Id: string;
  Expression?: string;
  Period?: number;
  ReturnData?: boolean;
  MetricStat?: {
    Metric: { Namespace: string; MetricName: string; Dimensions?: Dimension[] };
    Period: number;
    Stat: string;
  };
};

/**
 * The section 16 alarm list, by `spur:alarm-id` (plus the EventBridge follow-up and WP-810b's
 * identity provider reconcile).
 */
const ALARM_IDS = [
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
  'identity-provider-reconcile',
].sort();

/** Q-702: declared in the engine's list, but nothing emits them. */
const NOT_EMITTED = ['QueueAgeSeconds', 'WriteUnitsPerDocument'];
const EMITTED = Object.keys(METRIC_UNITS).filter((name) => !NOT_EMITTED.includes(name));

const tagOf = (props: Props, key: string): string | undefined =>
  (props.Tags as { Key: string; Value: string }[] | undefined)?.find((t) => t.Key === key)?.Value;

const dims = (list: Dimension[] | undefined): Record<string, unknown> =>
  Object.fromEntries((list ?? []).map((d) => [d.Name, d.Value]));

/** Renders a template string value: the partition is `aws`, other references `<ref>`. */
function render(value: unknown): string {
  if (typeof value === 'string') return value;
  if ((value as { Ref?: string }).Ref === 'AWS::Partition') return 'aws';
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join !== undefined) return join[1].map(render).join(join[0]);
  return '<ref>';
}

/** Renders every `Fn::Join` in a policy document, leaving other values as they are. */
function renderJoins(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(renderJoins);
  if (typeof value !== 'object' || value === null) return value;
  if ('Fn::Join' in value) return render(value);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderJoins(v)]));
}

describe.each(ENVIRONMENT_NAMES)('observability stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env, { account: DUMMY_ACCOUNTS[env] });
  const result = () => synthEnvironment(env);
  const template = () => result().templates.observability;
  const alarms = () =>
    Object.entries(template().findResources('AWS::CloudWatch::Alarm') as Record<string, Resource>)
      .map(([id, r]) => ({
        id,
        props: r.Properties,
        alarmId: tagOf(r.Properties, 'spur:alarm-id'),
      }))
      .sort((a, b) => String(a.props.AlarmName).localeCompare(String(b.props.AlarmName)));
  const byId = (alarmId: string) => alarms().filter((a) => a.alarmId === alarmId);
  const only = (alarmId: string) => {
    const found = byId(alarmId);
    expect(found).toHaveLength(1);
    return (found[0] as { props: Props }).props;
  };
  const queries = (props: Props) => (props.Metrics ?? []) as MetricQuery[];
  const topicId = () => Object.keys(template().findResources('AWS::SNS::Topic'))[0] as string;

  it('section 16 AC1 each listed alarm exists, tagged with a stable alarm id, and sends to the alarm topic', () => {
    expect([...new Set(alarms().map((a) => a.alarmId))].sort()).toEqual(ALARM_IDS);
    template().resourceCountIs('AWS::SNS::Topic', 1);
    template().hasResourceProperties('AWS::SNS::Topic', { TopicName: `spur-${env}-alarms` });
    for (const { props } of alarms()) {
      expect(String(props.AlarmName)).toMatch(new RegExp(`^spur-${env}-`));
      expect(props.AlarmActions).toEqual([{ Ref: topicId() }]);
      expect(props.AlarmDescription).toMatch(/docs\/runbooks\/[a-z-]+\.md/);
    }
  });

  it('section 16 AC1 Q-702 one alarm per job queue on the oldest message over 300 seconds', () => {
    const found = byId('queue-oldest-message').map(({ props }) => {
      expect(props).toMatchObject({
        Namespace: 'AWS/SQS',
        MetricName: 'ApproximateAgeOfOldestMessage',
        Statistic: 'Maximum',
        Threshold: 300,
        ComparisonOperator: 'GreaterThanThreshold',
        Period: config.observability.periodSeconds,
      });
      return dims(props.Dimensions as Dimension[]).QueueName;
    });
    // WP-813 AC8: the webhook queue has the same alarm.
    expect(found.sort()).toEqual([...JOB_QUEUES, 'webhook'].map((q) => `spur-${env}-${q}`).sort());
  });

  it('WP-813 AC8 section 16 both webhook queue alarms exist and their runbooks cover the queue', () => {
    for (const [alarmId, queue] of [
      ['dlq-messages', `spur-${env}-webhook-dlq`],
      ['queue-oldest-message', `spur-${env}-webhook`],
    ] as const) {
      const found = byId(alarmId).filter(
        ({ props }) => dims(props.Dimensions as Dimension[]).QueueName === queue,
      );
      expect(found).toHaveLength(1);
      expect(found[0]?.props.AlarmDescription).toContain(`docs/runbooks/${alarmId}.md`);
      const runbook = readFileSync(
        new URL(`../../../docs/runbooks/${alarmId}.md`, import.meta.url),
      );
      expect(runbook.toString()).toMatch(/`webhook`.*WP-813/);
    }
  });

  it('section 4 section 16 AC2 every DLQ in the app, the indexer, analytics and job-ingest on-failure queues included, alarms on any visible message', () => {
    const dlqs = Object.values(result().templates)
      .flatMap((t) => Object.values(t.findResources('AWS::SQS::Queue') as Record<string, Resource>))
      .map((q) => q.Properties.QueueName)
      .filter((n): n is string => typeof n === 'string' && n.endsWith('-dlq'))
      .sort();
    expect(dlqs).toEqual(
      expect.arrayContaining([
        `spur-${env}-indexer-dlq`,
        `spur-${env}-analytics-dlq`,
        `spur-${env}-job-ingest-dlq`,
        `spur-${env}-inbound-events-dlq`,
        `spur-${env}-large-dlq`,
        `spur-${env}-webhook-dlq`,
      ]),
    );
    expect(dlqs).toHaveLength(JOB_QUEUES.length + 6);
    const alarmed = byId('dlq-messages').map(({ props }) => {
      expect(props).toMatchObject({
        Namespace: 'AWS/SQS',
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Statistic: 'Maximum',
        Threshold: 0,
        ComparisonOperator: 'GreaterThanThreshold',
      });
      return dims(props.Dimensions as Dimension[]).QueueName;
    });
    expect(alarmed.sort()).toEqual(dlqs);
  });

  it('section 4 section 16 AC2 no DLQ alarm treats a missing metric as OK, nor any alarm whose target always reports', () => {
    // A missing metric on these means a wrong name or a broken target, never "all is well".
    const missing = [
      'dlq-messages',
      'queue-oldest-message',
      'opensearch-cluster-health',
      'aurora-capacity-max',
    ];
    expect(byId('dlq-messages').length).toBeGreaterThan(0);
    for (const { alarmId, props } of alarms()) {
      const expected = missing.includes(alarmId as string) ? 'missing' : 'notBreaching';
      expect({ name: props.AlarmName, treat: props.TreatMissingData }).toEqual({
        name: props.AlarmName,
        treat: expected,
      });
    }
  });

  it('section 16 AC1 no alarm that treats missing data as missing or breaching fills gaps in its math', () => {
    // FILL turns an absent data point into a value, so the alarm could never reach the
    // missing-data state its handling asks for (a deleted or unreachable target reads as OK).
    const strict = alarms().filter(({ props }) =>
      ['missing', 'breaching'].includes(String(props.TreatMissingData)),
    );
    expect(strict.length).toBeGreaterThan(0);
    for (const { props } of strict) {
      const fills = queries(props).filter((m) => /\bFILL\s*\(/i.test(m.Expression ?? ''));
      expect({ name: props.AlarmName, fills: fills.map((m) => m.Expression) }).toEqual({
        name: props.AlarmName,
        fills: [],
      });
    }
    expect(queries(only('opensearch-cluster-health')).find((m) => m.ReturnData !== false)).toEqual(
      expect.objectContaining({ Expression: 'MAX([yellow, red])' }),
    );
  });

  it('section 16 AC1 the error rate is Errors over FilesReceived plus DocumentsParsed, above 5% in 15 minutes', () => {
    const props = only('error-rate');
    expect(props).toMatchObject({ Threshold: 5, ComparisonOperator: 'GreaterThanThreshold' });
    const q = queries(props);
    const ret = q.filter((m) => m.ReturnData !== false);
    expect(ret).toHaveLength(1);
    expect(ret[0]?.Expression).toMatch(
      /^100 \* FILL\(\w+, 0\) \/ \(FILL\(\w+, 0\) \+ FILL\(\w+, 0\)\)$/,
    );
    const selects = q.filter((m) => m.Expression?.startsWith('SELECT'));
    expect(selects.map((m) => m.Expression).sort()).toEqual([
      'SELECT SUM(DocumentsParsed) FROM "Spur"',
      'SELECT SUM(Errors) FROM "Spur"',
      'SELECT SUM(FilesReceived) FROM "Spur"',
    ]);
    for (const m of selects) expect(m.Period).toBe(900);
  });

  it('section 16 the error-rate expression references only metrics the code emits', () => {
    for (const { props } of alarms()) {
      for (const m of queries(props)) {
        if (m.Expression?.startsWith('SELECT') !== true) continue;
        const [, name, namespace] = /^SELECT \w+\((\w+)\) FROM "([^"]+)"$/.exec(m.Expression) ?? [];
        expect(namespace).toBe('Spur');
        expect(EMITTED).toContain(name);
      }
      if (props.Namespace === 'Spur') expect(EMITTED).toContain(props.MetricName);
    }
  });

  it('REQ-CH-011 section 16 AC1 three failed polls within the configured window', () => {
    const props = only('channel-poll-failures');
    expect(props).toMatchObject({
      Threshold: 3,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
    expect(queries(props)).toEqual([
      expect.objectContaining({
        Expression: 'SELECT SUM(ChannelPollFailures) FROM "Spur"',
        Period: config.observability.channelPollWindowSeconds,
      }),
    ]);
  });

  it('CR-035 AC3 QueuedResent alarms on any value above zero, and AckOverdue likewise (section 16)', () => {
    for (const metric of ['QueuedResent', 'AckOverdue']) {
      const props = only(metric === 'QueuedResent' ? 'queued-resent' : 'ack-overdue');
      expect(props).toMatchObject({
        Namespace: 'Spur',
        MetricName: metric,
        Statistic: 'Sum',
        Threshold: 0,
        ComparisonOperator: 'GreaterThanThreshold',
        TreatMissingData: 'notBreaching',
      });
      expect(props.Dimensions).toBeUndefined();
    }
  });

  it('section 16 AC1 DynamoDB throttling on the table and each index', () => {
    const targets = byId('dynamodb-throttling').map(({ props }) => {
      expect(props).toMatchObject({ Threshold: 0, ComparisonOperator: 'GreaterThanThreshold' });
      const stats = queries(props).flatMap((m) => (m.MetricStat ? [m.MetricStat] : []));
      expect(stats.map((s) => s.Metric.MetricName).sort()).toEqual([
        'ReadThrottleEvents',
        'WriteThrottleEvents',
      ]);
      const d = dims(stats[0]?.Metric.Dimensions);
      expect(d.TableName).toBe(`spur-${env}-tracking`);
      return String(d.GlobalSecondaryIndexName ?? '(table)');
    });
    expect(targets.sort()).toEqual(
      ['(table)', ...TRACKING_TABLE.indexes.map((i) => i.name)].sort(),
    );
  });

  it('REQ-SRCH-001 AC1 the indexer iterator age over 60 seconds', () => {
    expect(only('indexer-iterator-age')).toMatchObject({
      Namespace: 'AWS/Lambda',
      MetricName: 'IteratorAge',
      Dimensions: [{ Name: 'FunctionName', Value: `spur-${env}-indexer` }],
      Statistic: 'Maximum',
      Threshold: 60_000,
      ComparisonOperator: 'GreaterThanThreshold',
    });
  });

  it('WP-810b AC5 a failed identity provider reconcile: the function Errors above 0 in 15 minutes', () => {
    const props = only('identity-provider-reconcile');
    expect(props).toMatchObject({
      AlarmName: `spur-${env}-identity-provider-reconcile`,
      Namespace: 'AWS/Lambda',
      MetricName: 'Errors',
      Dimensions: [{ Name: 'FunctionName', Value: `spur-${env}-provider-reconcile` }],
      Statistic: 'Sum',
      Period: 900,
      EvaluationPeriods: 1,
      Threshold: 0,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [{ Ref: topicId() }],
    });
    expect(props.AlarmDescription).toContain('docs/runbooks/identity-provider-reconcile.md');
    const runbook = readFileSync(
      new URL('../../../docs/runbooks/identity-provider-reconcile.md', import.meta.url),
      'utf8',
    );
    expect(runbook).toContain('`spur:alarm-id` = `identity-provider-reconcile`');
  });

  it('section 16 AC1 OpenSearch cluster health not green', () => {
    const props = only('opensearch-cluster-health');
    expect(props).toMatchObject({
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
    const stats = queries(props).flatMap((m) => (m.MetricStat ? [m.MetricStat] : []));
    expect(stats.map((s) => s.Metric.MetricName).sort()).toEqual([
      'ClusterStatus.red',
      'ClusterStatus.yellow',
    ]);
    for (const s of stats) {
      expect(s.Metric.Namespace).toBe('AWS/ES');
      expect(dims(s.Metric.Dimensions)).toEqual({
        DomainName: `spur-${env}-search`,
        ClientId: DUMMY_ACCOUNTS[env],
      });
    }
  });

  it('section 16 AC1 Aurora capacity at the configured maximum', () => {
    expect(only('aurora-capacity-max')).toMatchObject({
      Namespace: 'AWS/RDS',
      MetricName: 'ServerlessDatabaseCapacity',
      Dimensions: [{ Name: 'DBClusterIdentifier', Value: `spur-${env}-db` }],
      Statistic: 'Maximum',
      Threshold: config.database.maxCapacity,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
  });

  it('WP-605 follow-up WP-844 AC5 failed EventBridge rule and Scheduler deliveries alarm', () => {
    const props = only('eventbridge-delivery-failed');
    expect(props).toMatchObject({ Threshold: 0, ComparisonOperator: 'GreaterThanThreshold' });
    const stats = queries(props).flatMap((m) => (m.MetricStat ? [m.MetricStat.Metric] : []));
    const seen = stats.map(
      (m) => `${m.Namespace} ${m.MetricName} ${JSON.stringify(dims(m.Dimensions))}`,
    );
    expect(seen.sort()).toEqual(
      [
        `AWS/Events FailedInvocations {"RuleName":"spur-${env}-inbox-object-created"}`,
        // WP-844: the AS2 rule exists only with a Transfer Family server (not in test).
        ...(config.inbound.transfer === undefined
          ? []
          : [`AWS/Events FailedInvocations {"RuleName":"spur-${env}-transfer-as2-events"}`]),
        `AWS/Events FailedInvocations {"RuleName":"spur-${env}-auth-stack-updated"}`,
        `AWS/Scheduler InvocationDroppedCount {"ScheduleGroup":"default"}`,
        `AWS/Scheduler InvocationDroppedCount {"ScheduleGroup":"spur-${env}-polls"}`,
      ].sort(),
    );
  });

  it('REQ-SEC-011 AC7 the alarm topic is encrypted with the environment key and its policy names no wildcard principal', () => {
    const [, topic] = Object.entries(template().findResources('AWS::SNS::Topic'))[0] as [
      string,
      Resource,
    ];
    expect(JSON.stringify(topic.Properties.KmsMasterKeyId)).toMatch(
      new RegExp(`spur-${env}-keys:`),
    );
    const policies = Object.values(
      template().findResources('AWS::SNS::TopicPolicy') as Record<string, Resource>,
    );
    expect(policies).toHaveLength(1);
    const document = (policies[0] as Resource).Properties.PolicyDocument as { Statement: Props[] };
    const statements = document.Statement;
    expect(renderJoins(statements)).toEqual([
      {
        Effect: 'Allow',
        Principal: { Service: 'cloudwatch.amazonaws.com' },
        Action: 'sns:Publish',
        Resource: { Ref: topicId() },
        Condition: {
          StringEquals: { 'aws:SourceAccount': DUMMY_ACCOUNTS[env] },
          ArnLike: {
            'aws:SourceArn': `arn:aws:cloudwatch:${config.region}:${DUMMY_ACCOUNTS[env]}:alarm:spur-${env}-*`,
          },
        },
      },
    ]);
    const subscriptions = Object.values(
      template().findResources('AWS::SNS::Subscription') as Record<string, Resource>,
    );
    expect(subscriptions.map((s) => s.Properties.Endpoint).sort()).toEqual(
      [...config.observability.alarmEmails].sort(),
    );
  });

  it('REQ-SEC-011 AC7 the key lets CloudWatch and EventBridge use it only for the alarm topic and the inbound events DLQ', () => {
    const key = Object.values(
      result().templates.keys.findResources('AWS::KMS::Key') as Record<string, Resource>,
    )[0];
    const statements = ((key as Resource).Properties.KeyPolicy as { Statement: Props[] }).Statement;
    // The CUR export service's statement are pinned in cost.test.ts (WP-608c).
    const exportServices = ['bcm-data-exports.amazonaws.com'];
    const services = statements.filter((s) => {
      const service = (s.Principal as { Service?: string } | undefined)?.Service;
      return service !== undefined && !exportServices.includes(service);
    });
    const arn = (service: string, name: string) =>
      `arn:aws:${service}:${config.region}:${DUMMY_ACCOUNTS[env]}:${name}`;
    expect(renderJoins(services)).toEqual([
      {
        Effect: 'Allow',
        Principal: { Service: 'cloudwatch.amazonaws.com' },
        Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
        Resource: '*',
        Condition: {
          StringEquals: {
            'kms:EncryptionContext:aws:sns:topicArn': arn('sns', `spur-${env}-alarms`),
          },
        },
      },
      {
        Effect: 'Allow',
        Principal: { Service: 'events.amazonaws.com' },
        Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
        Resource: '*',
        Condition: {
          StringEquals: {
            'kms:EncryptionContext:aws:sqs:arn': arn('sqs', `spur-${env}-inbound-events-dlq`),
          },
        },
      },
    ]);
  });

  it('NFR-05 NFR-11 Q-702 AC6 the dashboard shows each emitted metric, queue ages, api init duration and WriteUnitsPerDocument', () => {
    const dashboards = Object.values(
      template().findResources('AWS::CloudWatch::Dashboard') as Record<string, Resource>,
    );
    expect(dashboards).toHaveLength(1);
    expect(dashboards[0]?.Properties.DashboardName).toBe(`spur-${env}`);
    const body = JSON.parse(render(dashboards[0]?.Properties.DashboardBody)) as {
      widgets: { type: string; properties: { metrics?: unknown[][]; query?: string } }[];
    };
    const metricWidgets = body.widgets.filter((w) => w.type === 'metric');
    const expressions = metricWidgets.flatMap((w) =>
      (w.properties.metrics ?? []).flatMap((m) =>
        m.flatMap((part) =>
          typeof part === 'object' && part !== null && 'expression' in part
            ? [part as { expression: string; label?: string; id?: string }]
            : [],
        ),
      ),
    );
    for (const name of EMITTED) {
      expect({ name, found: expressions.some((e) => e.expression.includes(`(${name})`)) }).toEqual({
        name,
        found: true,
      });
    }
    const text = JSON.stringify(body);
    for (const queue of JOB_QUEUES) {
      expect(text).toContain(
        `"AWS/SQS","ApproximateAgeOfOldestMessage","QueueName","spur-${env}-${queue}"`,
      );
    }
    const logs = body.widgets.filter((w) => w.type === 'log');
    expect(
      logs.some(
        (w) =>
          w.properties.query?.includes(`/aws/lambda/spur-${env}-api'`) === true &&
          w.properties.query.includes('@initDuration'),
      ),
    ).toBe(true);
    const wupd = expressions.find((e) => e.label === 'WriteUnitsPerDocument');
    expect(wupd).toBeDefined();
    expect(text).toContain(
      `"AWS/DynamoDB","ConsumedWriteCapacityUnits","TableName","spur-${env}-tracking"`,
    );
    for (const metric of [
      'ClusterStatus.green',
      'ServerlessDatabaseCapacity',
      'Throttles',
      'Duration',
      'Errors',
    ]) {
      expect(text).toContain(`"${metric}"`);
    }
  });
});
