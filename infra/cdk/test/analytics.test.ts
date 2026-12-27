import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import {
  identityStatements,
  type PolicyStatementJson,
  wildcardActions,
  wildcardResourceViolations,
} from './iam.ts';
import { DUMMY_ACCOUNTS, ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Resource = { Type: string; Properties: Record<string, unknown> };

const SAMPLE_QUERY = fileURLToPath(
  new URL('../../../docs/analytics/daily-documents-by-partner.sql', import.meta.url),
);

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const json = (value: unknown) => JSON.stringify(value);

/**
 * A resource as the text it becomes at deploy time: the partition as `aws`, the analytics
 * bucket's ARN as `BUCKET_ARN` and the environment key's import as `KEY_ARN`.
 */
function literal(value: unknown): string {
  if (typeof value === 'string') return value;
  const v = value as Record<string, unknown>;
  const join = v['Fn::Join'] as [string, unknown[]] | undefined;
  if (join !== undefined) return join[1].map(literal).join(join[0]);
  if (json(v) === '{"Ref":"AWS::Partition"}') return 'aws';
  const att = v['Fn::GetAtt'] as [string, string] | undefined;
  if (att?.[0].startsWith('AnalyticsBucket') && att[1] === 'Arn') return 'BUCKET_ARN';
  if (json(v).includes('Fn::ImportValue') && json(v).includes('keys')) return 'KEY_ARN';
  return json(v);
}

function resources(template: Template, type: string): [string, Resource][] {
  return Object.entries(template.findResources(type) as Record<string, Resource>);
}
const only = (template: Template, type: string): [string, Resource] => {
  const found = resources(template, type);
  expect(found).toHaveLength(1);
  return found[0] as [string, Resource];
};

describe.each(ENVIRONMENT_NAMES)('analytics stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.analytics;
  const roleId = (name: string): string => {
    const found = resources(template(), 'AWS::IAM::Role').find(
      ([, r]) => r.Properties.RoleName === `spur-${env}-${name}`,
    );
    if (found === undefined) throw new Error(`no role ${name}`);
    return found[0];
  };
  /** Every identity statement of the role, from its inline and attached policies. */
  const statementsOf = (name: string): PolicyStatementJson[] => {
    const id = roleId(name);
    return identityStatements(template())
      .filter(({ id: policy }) => {
        const p = template().toJSON().Resources[policy] as Resource;
        return policy === id || json(p.Properties.Roles).includes(`"${id}"`);
      })
      .map(({ statement }) => statement);
  };
  const actionsOf = (name: string) =>
    [...new Set(statementsOf(name).flatMap((s) => asArray(s.Action)))].sort();

  it('section 7 REQ-SEC-004 AC4 the analytics bucket is SSE-KMS with the environment key, TLS-only, versioned and expiring per config', () => {
    const [, bucket] = only(template(), 'AWS::S3::Bucket');
    const p = bucket.Properties;
    expect(p.BucketName).toBe(`spur-${env}-analytics`);
    const sse = (p.BucketEncryption as { ServerSideEncryptionConfiguration: unknown[] })
      .ServerSideEncryptionConfiguration[0] as {
      ServerSideEncryptionByDefault: { SSEAlgorithm: string; KMSMasterKeyID: unknown };
    };
    expect(sse.ServerSideEncryptionByDefault.SSEAlgorithm).toBe('aws:kms');
    expect(json(sse.ServerSideEncryptionByDefault.KMSMasterKeyID)).toContain(`spur-${env}-keys`);
    expect(p.VersioningConfiguration).toEqual(
      config.analytics.versioned ? { Status: 'Enabled' } : undefined,
    );
    expect(p.PublicAccessBlockConfiguration).toMatchObject({ BlockPublicAcls: true });
    const rules = (p.LifecycleConfiguration as { Rules: Record<string, unknown>[] }).Rules;
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          Prefix: 'athena-results/',
          ExpirationInDays: config.analytics.resultsDays,
        }),
        expect.objectContaining({
          Prefix: 'errors/',
          ExpirationInDays: config.analytics.errorDays,
        }),
      ]),
    );
    // Iceberg data and metadata files are never expired by lifecycle: that breaks the tables.
    expect(json(rules)).not.toContain('warehouse/');
    const [, policy] = only(template(), 'AWS::S3::BucketPolicy');
    expect(json(policy.Properties.PolicyDocument)).toContain('"aws:SecureTransport":"false"');
  });

  it('section 7 AC4 AC9 the Glue tables artifacts and artifact_events are Iceberg tables partitioned by tenant and day', () => {
    const [, db] = only(template(), 'AWS::Glue::Database');
    expect(db.Properties.DatabaseInput).toMatchObject({ Name: `spur_${env}_analytics` });
    // The CUR table (WP-608c, cost.test.ts) is a Parquet table, not Iceberg.
    const all = resources(template(), 'AWS::Glue::Table').map(([, t]) => t.Properties);
    const tables = all.filter((t) => (t.TableInput as { Name: string }).Name !== 'cost_and_usage');
    expect(all).toHaveLength(3);
    expect(tables.map((t) => (t.TableInput as { Name: string }).Name).sort()).toEqual([
      'artifact_events',
      'artifacts',
    ]);
    for (const t of tables) {
      expect(t.DatabaseName).toBe(`spur_${env}_analytics`);
      const iceberg = (t.OpenTableFormatInput as { IcebergInput: Record<string, unknown> })
        .IcebergInput;
      expect(iceberg).toMatchObject({ MetadataOperation: 'CREATE', Version: '2' });
      const input = iceberg.IcebergTableInput as {
        Location: unknown;
        Schema: { Fields: { Id: number; Name: string; Type: string }[] };
        PartitionSpec: { Fields: { Name: string; SourceId: number; Transform: string }[] };
      };
      const name = (t.TableInput as { Name: string }).Name;
      expect(json(input.Location)).toContain(`/warehouse/${name}/`);
      const field = (n: string) => input.Schema.Fields.find((f) => f.Name === n);
      expect(field('tenant_id')?.Type).toBe('string');
      expect(field('day')?.Type).toBe('date');
      expect(field('changed_at')?.Type).toBe('timestamptz');
      expect(input.PartitionSpec.Fields.map((f) => [f.SourceId, f.Transform])).toEqual([
        [field('tenant_id')?.Id, 'identity'],
        [field('changed_at')?.Id, 'day'],
      ]);
      // No payload columns (REQ-SEC-003).
      expect(json(input.Schema)).not.toMatch(/blob|tree|filename|error_message/);
    }
  });

  it('section 7 REQ-SEC-004 AC4 the Firehose stream writes Iceberg on the analytics bucket, routed by table field, encrypted with the key', () => {
    const [, stream] = only(template(), 'AWS::KinesisFirehose::DeliveryStream');
    const p = stream.Properties;
    expect(p.DeliveryStreamName).toBe(`spur-${env}-analytics`);
    expect(p.DeliveryStreamType).toBe('DirectPut');
    expect(p.DeliveryStreamEncryptionConfigurationInput).toMatchObject({
      KeyType: 'CUSTOMER_MANAGED_CMK',
    });
    expect(json(p.DeliveryStreamEncryptionConfigurationInput)).toContain(`spur-${env}-keys`);
    const dest = p.IcebergDestinationConfiguration as Record<string, unknown>;
    expect(dest.AppendOnly).toBe(true);
    expect(json(dest.RoleARN)).toContain('AnalyticsFirehoseRole');
    expect(json(dest.CatalogConfiguration)).toContain(':catalog');
    expect(
      (dest.DestinationTableConfigurationList as Record<string, string>[]).map((t) => [
        t.DestinationDatabaseName,
        t.DestinationTableName,
        t.S3ErrorOutputPrefix,
      ]),
    ).toEqual([
      [`spur_${env}_analytics`, 'artifacts', 'errors/artifacts/'],
      [`spur_${env}_analytics`, 'artifact_events', 'errors/artifact_events/'],
    ]);
    const s3 = dest.S3Configuration as Record<string, unknown>;
    expect(json(s3.BucketARN)).toContain('AnalyticsBucket');
    expect(s3.ErrorOutputPrefix).toBe('errors/');
    expect(json(s3.EncryptionConfiguration)).toContain(`spur-${env}-keys`);
    const processors = (dest.ProcessingConfiguration as { Processors: unknown[] }).Processors;
    expect(json(processors)).toContain('MetadataExtraction');
    expect(json(processors)).toContain(
      `destinationDatabaseName:\\"spur_${env}_analytics\\",destinationTableName:.destination_table`,
    );
  });

  it('REQ-SEC-011 the Firehose role is assumed only by Firehose for this account and holds only its Glue, S3, key and log grants', () => {
    const [, role] = resources(template(), 'AWS::IAM::Role').find(
      ([, r]) => r.Properties.RoleName === `spur-${env}-analytics-firehose`,
    ) as [string, Resource];
    expect(role.Properties.AssumeRolePolicyDocument).toEqual({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: 'sts:AssumeRole',
          Principal: { Service: 'firehose.amazonaws.com' },
          Condition: { StringEquals: { 'aws:SourceAccount': DUMMY_ACCOUNTS[env] } },
        },
      ],
    });
    expect(actionsOf('analytics-firehose')).toEqual([
      'glue:GetDatabase',
      'glue:GetTable',
      'glue:UpdateTable',
      'kms:Decrypt',
      'kms:GenerateDataKey',
      'logs:PutLogEvents',
      's3:AbortMultipartUpload',
      's3:DeleteObject',
      's3:GetBucketLocation',
      's3:GetObject',
      's3:ListBucket',
      's3:ListBucketMultipartUploads',
      's3:PutObject',
    ]);
    // Each statement's resources as literal ARNs, exactly (a widened or extra resource fails).
    const glue = `arn:aws:glue:${config.region}:${DUMMY_ACCOUNTS[env]}:`;
    const db = `spur_${env}_analytics`;
    expect(
      statementsOf('analytics-firehose')
        .map((s) => [asArray(s.Action).join(','), asArray(s.Resource).map(literal)])
        .sort(),
    ).toEqual(
      [
        [
          'glue:GetDatabase,glue:GetTable,glue:UpdateTable',
          [
            `${glue}catalog`,
            `${glue}database/${db}`,
            `${glue}table/${db}/artifacts`,
            `${glue}table/${db}/artifact_events`,
          ],
        ],
        ['s3:GetBucketLocation,s3:ListBucket,s3:ListBucketMultipartUploads', ['BUCKET_ARN']],
        [
          's3:AbortMultipartUpload,s3:GetObject,s3:PutObject,s3:DeleteObject',
          ['BUCKET_ARN/warehouse/*', 'BUCKET_ARN/errors/*'],
        ],
        ['kms:Decrypt', ['KEY_ARN']],
        ['kms:GenerateDataKey', ['KEY_ARN']],
        [
          'logs:PutLogEvents',
          [
            `arn:aws:logs:${config.region}:${DUMMY_ACCOUNTS[env]}:log-group:/aws/kinesisfirehose/spur-${env}-analytics:log-stream:IcebergDelivery`,
          ],
        ],
      ].sort(),
    );
    for (const s of statementsOf('analytics-firehose')) {
      if (asArray(s.Action).some((a) => a.startsWith('kms:'))) {
        expect(s.Condition).toEqual({
          StringEquals: { 'kms:ViaService': [`s3.${config.region}.amazonaws.com`] },
        });
      }
    }
  });

  it('REQ-SEC-011 Q-696 AC5 the analytics function reads the table stream with ReportBatchItemFailures and an on-failure DLQ, outside the VPC', () => {
    const [fnId, fn] = resources(template(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-analytics`,
    ) as [string, Resource];
    expect(fn.Properties.VpcConfig).toBeUndefined();
    const vars = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(Object.keys(vars).sort()).toEqual([
      'AWS_LAMBDA_EXEC_WRAPPER',
      'SPUR_AWS_REGION',
      'SPUR_FIREHOSE_STREAM',
      'SPUR_RUNTIME',
    ]);
    const [, mapping] = only(template(), 'AWS::Lambda::EventSourceMapping');
    expect(mapping.Properties.FunctionName).toEqual({ Ref: fnId });
    expect(json(mapping.Properties.EventSourceArn)).toContain(`spur-${env}-tracking`);
    const dlq = resources(template(), 'AWS::SQS::Queue').find(
      ([, q]) => q.Properties.QueueName === `spur-${env}-analytics-dlq`,
    ) as [string, Resource];
    expect(json(dlq[1].Properties.KmsMasterKeyId)).toContain(`spur-${env}-keys`);
    expect(mapping.Properties).toMatchObject({
      StartingPosition: 'TRIM_HORIZON',
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
      BatchSize: config.analytics.stream.batchSize,
      MaximumRetryAttempts: config.analytics.stream.retryAttempts,
      DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [dlq[0], 'Arn'] } } },
    });
  });

  it('REQ-SEC-011 Q-696 AC5 the analytics role may call only firehose:PutRecordBatch on its stream', () => {
    expect(actionsOf('analytics')).toEqual([
      'dynamodb:DescribeStream',
      'dynamodb:GetRecords',
      'dynamodb:GetShardIterator',
      'dynamodb:ListStreams',
      'firehose:PutRecordBatch',
      'kms:Decrypt',
      'kms:GenerateDataKey',
      'logs:CreateLogStream',
      'logs:PutLogEvents',
      'sqs:GetQueueAttributes',
      'sqs:GetQueueUrl',
      'sqs:SendMessage',
      'xray:PutTelemetryRecords',
      'xray:PutTraceSegments',
    ]);
    const firehose = statementsOf('analytics').filter((s) =>
      asArray(s.Action).some((a) => a.startsWith('firehose:')),
    );
    expect(firehose.map((s) => [s.Action, json(s.Resource)])).toEqual([
      ['firehose:PutRecordBatch', expect.stringContaining('AnalyticsStream')],
    ]);
    const kms = statementsOf('analytics').filter((s) =>
      asArray(s.Action).some((a) => a.startsWith('kms:')),
    );
    const via = (action: string) =>
      kms
        .filter((s) => asArray(s.Action).includes(action))
        .flatMap((s) =>
          asArray(
            (s.Condition as { StringEquals: { 'kms:ViaService': string[] } }).StringEquals[
              'kms:ViaService'
            ],
          ),
        )
        .map((v) => v.replace(`.${config.region}.amazonaws.com`, ''))
        .sort();
    expect({ decrypt: via('kms:Decrypt'), generate: via('kms:GenerateDataKey') }).toEqual({
      decrypt: ['dynamodb', 'sqs'],
      generate: ['sqs'],
    });
  });

  it('REQ-SEC-011 no wildcard resources beyond the allow-list', () => {
    expect(wildcardResourceViolations(template())).toEqual([]);
    expect(wildcardActions(template())).toEqual([
      'dynamodb:ListStreams',
      'xray:PutTelemetryRecords',
      'xray:PutTraceSegments',
    ]);
  });

  it('section 18 AC6 AC9 the Athena workgroup enforces encrypted results in the analytics bucket and a bytes-scanned limit', () => {
    const [, wg] = only(template(), 'AWS::Athena::WorkGroup');
    expect(wg.Properties.Name).toBe(`spur-${env}-analytics`);
    const c = wg.Properties.WorkGroupConfiguration as Record<string, unknown>;
    expect(c).toMatchObject({
      EnforceWorkGroupConfiguration: true,
      BytesScannedCutoffPerQuery: config.analytics.bytesScannedCutoffBytes,
      ResultConfiguration: { EncryptionConfiguration: { EncryptionOption: 'SSE_KMS' } },
    });
    const result = json(c.ResultConfiguration);
    expect(result).toContain('/athena-results/');
    expect(result).toContain('AnalyticsBucket');
    expect(result).toContain(`spur-${env}-keys`);
  });

  it('section 18 AC6 the workgroup holds the sample report as a named query identical to the committed SQL', () => {
    const [, query] = only(template(), 'AWS::Athena::NamedQuery');
    expect(query.Properties).toMatchObject({
      Name: 'daily-documents-by-partner',
      Database: `spur_${env}_analytics`,
      QueryString: readFileSync(SAMPLE_QUERY, 'utf8'),
    });
    expect(json(query.Properties.WorkGroup)).toContain('AnalyticsWorkGroup');
  });

  it('section 16 AC7 the analytics DLQ has an alarm on the alarm topic', () => {
    const alarms = resources(
      synthEnvironment(env).templates.observability,
      'AWS::CloudWatch::Alarm',
    );
    const found = alarms.find(
      ([, a]) => a.Properties.AlarmName === `spur-${env}-dlq-messages-analytics-dlq`,
    );
    expect(found?.[1].Properties).toMatchObject({
      Dimensions: [{ Name: 'QueueName', Value: `spur-${env}-analytics-dlq` }],
      Threshold: 0,
    });
  });
});
