import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENTS, parseEnvironmentConfig } from '../src/config/index.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  synthEnvironment,
  synthObservabilityStacks,
} from './synth.ts';

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = {
  Effect: string;
  Principal?: { Service?: string | string[] };
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

const json = (value: unknown) => JSON.stringify(value);
/** A value as deployed: `Fn::Join` joined and the partition as `aws`; other tokens kept. */
function render(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(render);
  if (typeof value !== 'object' || value === null) return value;
  const v = value as Record<string, unknown>;
  if (json(v) === '{"Ref":"AWS::Partition"}') return 'aws';
  const join = v['Fn::Join'] as [string, unknown[]] | undefined;
  if (join !== undefined) {
    const parts = join[1].map(render);
    if (parts.every((p) => typeof p === 'string')) return parts.join(join[0]);
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, render(x)]));
}
const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const only = (template: Template, type: string): Resource => {
  const found = Object.values(template.findResources(type)) as Resource[];
  expect(found).toHaveLength(1);
  return found[0] as Resource;
};
const statementsFor = (document: unknown, service: string): Statement[] =>
  ((document as { Statement: Statement[] }).Statement ?? []).filter((s) =>
    asArray(s.Principal?.Service).includes(service),
  );

describe.each(ENVIRONMENT_NAMES)('cost report resources (%s)', (env) => {
  const templates = () => synthEnvironment(env).templates;
  const account = DUMMY_ACCOUNTS[env];

  it('NFR-10 WP-608c AC2 a CUR 2.0 data export writes daily Parquet into the analytics bucket', () => {
    const exp = only(templates().analytics, 'AWS::BCMDataExports::Export').Properties.Export as {
      Name: string;
      DataQuery: { QueryStatement: string; TableConfigurations: Record<string, unknown> };
      DestinationConfigurations: { S3Destination: Record<string, unknown> };
      RefreshCadence: { Frequency: string };
    };
    expect(exp.Name).toBe(`spur-${env}-cur`);
    expect(exp.DataQuery.QueryStatement).toMatch(/FROM COST_AND_USAGE_REPORT$/);
    for (const column of [
      'line_item_usage_start_date',
      'line_item_unblended_cost',
      'resource_tags',
    ]) {
      expect(exp.DataQuery.QueryStatement).toContain(column);
    }
    expect(exp.DataQuery.TableConfigurations).toEqual({
      COST_AND_USAGE_REPORT: {
        TIME_GRANULARITY: 'DAILY',
        INCLUDE_RESOURCES: 'FALSE',
        INCLUDE_MANUAL_DISCOUNT_COMPATIBILITY: 'FALSE',
        INCLUDE_SPLIT_COST_ALLOCATION_DATA: 'FALSE',
      },
    });
    expect(exp.DestinationConfigurations.S3Destination).toMatchObject({
      S3Prefix: 'cost',
      S3Region: 'us-east-1',
      S3BucketOwner: account,
      S3OutputConfigurations: {
        Compression: 'PARQUET',
        Format: 'PARQUET',
        OutputType: 'CUSTOM',
        Overwrite: 'OVERWRITE_REPORT',
      },
    });
    expect(json(exp.DestinationConfigurations.S3Destination.S3Bucket)).toMatch(/AnalyticsBucket/);
    expect(exp.RefreshCadence.Frequency).toBe('SYNCHRONOUS');
  });

  it('NFR-10 WP-608c AC2 the bucket is SSE-KMS with the environment key, and the export service may write only cost/', () => {
    const bucket = Object.values(
      templates().analytics.findResources('AWS::S3::Bucket'),
    )[0] as Resource;
    const rule = json(bucket.Properties.BucketEncryption);
    expect(rule).toContain('aws:kms');
    // The environment key, imported from the keys stack.
    expect(rule).toContain(`spur-${env}-keys`);
    const policy = only(templates().analytics, 'AWS::S3::BucketPolicy').Properties.PolicyDocument;
    expect(statementsFor(policy, 'billingreports.amazonaws.com')).toEqual([]);
    const statements = statementsFor(policy, 'bcm-data-exports.amazonaws.com');
    expect(statements).toHaveLength(1);
    const [s] = statements as [Statement];
    expect(s.Effect).toBe('Allow');
    expect(s.Action).toBe('s3:PutObject');
    expect(json(s.Resource)).toContain('/cost/*');
    expect(asArray(s.Resource)).toHaveLength(1);
    expect(render(s.Condition)).toEqual({
      StringEquals: { 'aws:SourceAccount': account },
      ArnLike: { 'aws:SourceArn': `arn:aws:bcm-data-exports:us-east-1:${account}:export/*` },
    });
  });

  it('NFR-10 WP-608c AC2 Q-869 the key lets the export service encrypt only for the analytics bucket', () => {
    const key = only(templates().keys, 'AWS::KMS::Key').Properties.KeyPolicy;
    expect(statementsFor(key, 'billingreports.amazonaws.com')).toEqual([]);
    for (const service of ['bcm-data-exports.amazonaws.com']) {
      const [s, ...rest] = statementsFor(key, service);
      expect(rest).toEqual([]);
      expect(asArray(s?.Action).sort()).toEqual(['kms:Decrypt', 'kms:GenerateDataKey']);
      expect(render(s?.Condition)).toEqual({
        StringEquals: {
          'aws:SourceAccount': account,
          'kms:EncryptionContext:aws:s3:arn': `arn:aws:s3:::spur-${env}-analytics`,
        },
      });
    }
  });

  it('NFR-10 WP-608c AC2 an Athena table over the export, partitioned by billing period with projection', () => {
    const tables = Object.values(
      templates().analytics.findResources('AWS::Glue::Table'),
    ) as Resource[];
    const table = tables.find(
      (t) => (t.Properties.TableInput as { Name?: string }).Name === 'cost_and_usage',
    );
    expect(table).toBeDefined();
    const input = table?.Properties.TableInput as {
      TableType: string;
      PartitionKeys: { Name: string; Type: string }[];
      Parameters: Record<string, string>;
      StorageDescriptor: {
        Location: unknown;
        InputFormat: string;
        SerdeInfo: { SerializationLibrary: string };
        Columns: { Name: string; Type: string }[];
      };
    };
    expect(table?.Properties.DatabaseName).toBe(`spur_${env}_analytics`);
    expect(input.TableType).toBe('EXTERNAL_TABLE');
    expect(input.PartitionKeys).toEqual([{ Name: 'billing_period', Type: 'string' }]);
    expect(input.StorageDescriptor.SerdeInfo.SerializationLibrary).toBe(
      'org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe',
    );
    expect(input.StorageDescriptor.Columns).toEqual([
      { Name: 'line_item_usage_start_date', Type: 'timestamp' },
      { Name: 'line_item_unblended_cost', Type: 'double' },
      { Name: 'line_item_product_code', Type: 'string' },
      { Name: 'line_item_line_item_type', Type: 'string' },
      { Name: 'resource_tags', Type: 'map<string,string>' },
    ]);
    const location = `s3://spur-${env}-analytics/cost/spur-${env}-cur/data/`;
    expect(json(input.StorageDescriptor.Location)).toContain(location);
    expect(input.Parameters).toMatchObject({
      classification: 'parquet',
      'projection.enabled': 'true',
      'projection.billing_period.type': 'date',
      'projection.billing_period.format': 'yyyy-MM',
      'projection.billing_period.interval': '1',
      'projection.billing_period.interval.unit': 'MONTHS',
    });
    expect(input.Parameters['storage.location.template']).toBe(
      `${location}BILLING_PERIOD=\${billing_period}/`,
    );
  });

  it('NFR-10 WP-608c AC3 the committed config sets no budget threshold, so no budget exists (G6 fixes it)', () => {
    expect(templates().observability.findResources('AWS::Budgets::Budget')).toEqual({});
    const key = only(templates().keys, 'AWS::KMS::Key').Properties.KeyPolicy;
    expect(statementsFor(key, 'budgets.amazonaws.com')).toEqual([]);
  });
});

/** The keys and observability stacks of staging with a `cost` config variant, offline. */
const synthObservability = (cost: Record<string, unknown>) =>
  synthObservabilityStacks(
    parseEnvironmentConfig({ ...ENVIRONMENTS.staging, account: DUMMY_ACCOUNTS.staging, cost }),
  );

describe('NFR-10 budget', () => {
  it('NFR-10 WP-608c AC3 with a threshold in config the budget exists and notifies the alarm topic', () => {
    const { keys, observability } = synthObservability({ monthlyBudgetUsd: 2500 });
    const budget = only(observability, 'AWS::Budgets::Budget').Properties as {
      Budget: Record<string, unknown>;
      NotificationsWithSubscribers: {
        Notification: Record<string, unknown>;
        Subscribers: { SubscriptionType: string; Address: unknown }[];
      }[];
    };
    expect(budget.Budget).toEqual({
      BudgetName: 'spur-staging-monthly-cost',
      BudgetType: 'COST',
      TimeUnit: 'MONTHLY',
      BudgetLimit: { Amount: 2500, Unit: 'USD' },
      CostFilters: { TagKeyValue: ['user:spur:env$staging'] },
    });
    expect(budget.NotificationsWithSubscribers.map((n) => n.Notification)).toEqual([
      {
        NotificationType: 'ACTUAL',
        ComparisonOperator: 'GREATER_THAN',
        Threshold: 100,
        ThresholdType: 'PERCENTAGE',
      },
      {
        NotificationType: 'FORECASTED',
        ComparisonOperator: 'GREATER_THAN',
        Threshold: 100,
        ThresholdType: 'PERCENTAGE',
      },
    ]);
    for (const n of budget.NotificationsWithSubscribers) {
      expect(n.Subscribers).toHaveLength(1);
      expect(n.Subscribers[0]?.SubscriptionType).toBe('SNS');
      expect(json(n.Subscribers[0]?.Address)).toMatch(/AlarmTopic/);
    }
    // Budgets may publish to the topic, for this account only, and use the key for it only.
    const topicPolicy = only(observability, 'AWS::SNS::TopicPolicy').Properties.PolicyDocument;
    const [publish, ...more] = statementsFor(topicPolicy, 'budgets.amazonaws.com');
    expect(more).toEqual([]);
    expect(publish?.Action).toBe('sns:Publish');
    expect(render(publish?.Condition)).toEqual({
      StringEquals: { 'aws:SourceAccount': DUMMY_ACCOUNTS.staging },
      ArnLike: { 'aws:SourceArn': `arn:aws:budgets::${DUMMY_ACCOUNTS.staging}:budget/*` },
    });
    const key = only(keys, 'AWS::KMS::Key').Properties.KeyPolicy;
    const [use, ...others] = statementsFor(key, 'budgets.amazonaws.com');
    expect(others).toEqual([]);
    expect(asArray(use?.Action).sort()).toEqual(['kms:Decrypt', 'kms:GenerateDataKey']);
    expect(json(use?.Condition)).toContain('kms:EncryptionContext:aws:sns:topicArn');
    expect(json(use?.Condition)).toContain(':spur-staging-alarms');
  });

  it('NFR-10 WP-608c AC3 without a threshold no budget, no Budgets topic statement and no key statement', () => {
    const { keys, observability } = synthObservability({});
    expect(observability.findResources('AWS::Budgets::Budget')).toEqual({});
    const topicPolicy = only(observability, 'AWS::SNS::TopicPolicy').Properties.PolicyDocument;
    expect(statementsFor(topicPolicy, 'budgets.amazonaws.com')).toEqual([]);
    const key = only(keys, 'AWS::KMS::Key').Properties.KeyPolicy;
    expect(statementsFor(key, 'budgets.amazonaws.com')).toEqual([]);
  });

  it('NFR-10 WP-608c AC3 the config refuses a budget that is not a positive amount', () => {
    for (const monthlyBudgetUsd of [0, -1, 'lots']) {
      expect(() =>
        parseEnvironmentConfig({
          ...ENVIRONMENTS.staging,
          account: DUMMY_ACCOUNTS.staging,
          cost: { monthlyBudgetUsd },
        }),
      ).toThrow(/cost\.monthlyBudgetUsd/);
    }
  });
});
