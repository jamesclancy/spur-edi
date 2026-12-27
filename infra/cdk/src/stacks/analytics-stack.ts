import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Aws, Duration } from 'aws-cdk-lib';
import { CfnNamedQuery, CfnWorkGroup } from 'aws-cdk-lib/aws-athena';
import { type ITable, Table } from 'aws-cdk-lib/aws-dynamodb';
import { CfnDatabase, CfnTable } from 'aws-cdk-lib/aws-glue';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { CfnDeliveryStream } from 'aws-cdk-lib/aws-kinesisfirehose';
import { type IKey, Key } from 'aws-cdk-lib/aws-kms';
import { StartingPosition } from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource, SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources';
import { LogGroup, LogStream, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { SpurFunction } from '../constructs/spur-function.ts';
import { type FunctionCodeFactory, type FunctionEntry, REPO_ROOT } from '../functions/bundle.ts';
import { analyticsBucketName, removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';
import { CostReport } from './cost-report.ts';
import { DLQ_RETENTION, encryptedQueue, grantKey } from './grants.ts';

/** The `analytics` forwarder's entry (WP-609). */
export const ANALYTICS_FUNCTION_ENTRY: FunctionEntry = {
  path: 'apps/indexer/src/analytics-lambda.ts',
  scriptSandbox: false,
  compiles: false,
};

/** The committed sample report; the workgroup's named query has the same text (AC6). */
export const SAMPLE_QUERY_FILE = 'docs/analytics/daily-documents-by-partner.sql';
/** Bucket prefixes: Iceberg tables, Firehose error output, Athena results. */
const WAREHOUSE = 'warehouse/';
const ERRORS = 'errors/';
const RESULTS = 'athena-results/';
const DELIVERY_LOG_STREAM = 'IcebergDelivery';

type Column = readonly [name: string, type: string];
/** `name:type` pairs; a bare name is a string column. */
const columns = (spec: string): Column[] =>
  spec.split(/\s+/).map((c) => {
    const [name = '', type = 'string'] = c.split(':');
    return [name, type];
  });
/** Partition fields of both tables (section 7): tenant, and the day of `changed_at`. */
const COMMON = columns('tenant_id day:date changed_at:timestamptz artifact_id');
/**
 * The columns of the rows `apps/indexer/src/analytics.ts` writes (SPEC-Q-850): ids, states,
 * codes and times, no payload. `destination_table` only routes a row and is not a column.
 */
export const ANALYTICS_COLUMNS: Readonly<Record<string, readonly Column[]>> = {
  artifacts: [
    ...COMMON,
    ...columns(
      'change kind direction stage status editype message_type from_partner_id to_partner_id ' +
        'business_ref control_ref test:boolean run_id route_id channel_id parent_ids ' +
        'mapping_version_id attempt:int error_code ack_state ack_due_at:timestamptz ' +
        'version:long created_at:timestamptz updated_at:timestamptz',
    ),
  ],
  artifact_events: [...COMMON, ...columns('seq:int level code message data')],
};
const REQUIRED = new Set(COMMON.map(([name]) => name));

export interface AnalyticsStackProps extends SpurStackProps {
  readonly key: IKey;
  readonly trackingTable: ITable;
  readonly functionCode: FunctionCodeFactory;
}

/**
 * Long-term analytics (WP-609, section 7, Q-696): the `analytics` function on the tracking
 * table's stream writes rows to a Data Firehose stream, whose Iceberg destination writes the
 * Glue tables `artifacts` and `artifact_events` on the analytics bucket; an Athena workgroup
 * queries them, with the committed sample report as a named query. The CUR 2.0 export and its
 * table (WP-608c) share the bucket and the database.
 */
export class AnalyticsStack extends SpurStack {
  readonly bucket: Bucket;
  readonly databaseName: string;
  readonly function: SpurFunction;

  constructor(scope: Construct, id: string, props: AnalyticsStackProps) {
    super(scope, id, props);
    const { config } = props;
    const env = config.envName;
    const cfg = config.analytics;
    // By ARN: grants go into these roles' policies, never the key policy.
    const key = Key.fromKeyArn(this, 'EnvironmentKey', props.key.keyArn);
    const keyRef = { keyArn: key.keyArn, region: this.region };
    this.databaseName = `spur_${env}_analytics`;

    this.bucket = new Bucket(this, 'AnalyticsBucket', {
      bucketName: analyticsBucketName(env),
      encryption: BucketEncryption.KMS,
      encryptionKey: key,
      bucketKeyEnabled: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      versioned: cfg.versioned,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: removalPolicyOf(config),
      // Iceberg files are never expired here: Iceberg tracks them, and expiry breaks the tables.
      lifecycleRules: [
        { id: 'expire-results', prefix: RESULTS, expiration: Duration.days(cfg.resultsDays) },
        { id: 'expire-errors', prefix: ERRORS, expiration: Duration.days(cfg.errorDays) },
        {
          id: 'expire-noncurrent-versions',
          noncurrentVersionExpiration: Duration.days(cfg.noncurrentVersionDays),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // The Glue database and the Iceberg tables, partitioned by tenant and day (section 7).
    const database = new CfnDatabase(this, 'AnalyticsDatabase', {
      catalogId: this.account,
      databaseInput: { name: this.databaseName, description: `spur ${env} analytics (WP-609)` },
    });
    const glue = (resource: string) =>
      `arn:${Aws.PARTITION}:glue:${this.region}:${this.account}:${resource}`;
    const tableArns: string[] = [];
    for (const [name, columns] of Object.entries(ANALYTICS_COLUMNS)) {
      const id = (column: string) => columns.findIndex(([n]) => n === column) + 1;
      const table = new CfnTable(this, `Table-${name}`, {
        catalogId: this.account,
        databaseName: this.databaseName,
        tableInput: { name, tableType: 'EXTERNAL_TABLE' },
        openTableFormatInput: {
          icebergInput: {
            metadataOperation: 'CREATE',
            version: '2',
            icebergTableInput: {
              location: `s3://${this.bucket.bucketName}/${WAREHOUSE}${name}/`,
              schema: {
                type: 'struct',
                schemaId: 0,
                fields: columns.map(([field, type], i) => ({
                  id: i + 1,
                  name: field,
                  type,
                  required: REQUIRED.has(field),
                })),
              },
              partitionSpec: {
                specId: 0,
                fields: [
                  {
                    fieldId: 1000,
                    name: 'tenant_id',
                    sourceId: id('tenant_id'),
                    transform: 'identity',
                  },
                  {
                    fieldId: 1001,
                    name: 'changed_at_day',
                    sourceId: id('changed_at'),
                    transform: 'day',
                  },
                ],
              },
            },
          },
        },
      });
      table.node.addDependency(database);
      tableArns.push(glue(`table/${this.databaseName}/${name}`));
    }

    // Firehose's own role: the catalog and tables, the bucket's Iceberg and error prefixes, the key
    // through S3, and its delivery log stream.
    // Named literally, so the role's log grant is a literal ARN.
    const deliveryLogGroup = `/aws/kinesisfirehose/spur-${env}-analytics`;
    const logGroup = new LogGroup(this, 'FirehoseLogs', {
      logGroupName: deliveryLogGroup,
      retention: config.logRetentionDays as RetentionDays,
      removalPolicy: removalPolicyOf(config),
    });
    const logStream = new LogStream(this, 'FirehoseLogStream', {
      logGroup,
      logStreamName: DELIVERY_LOG_STREAM,
      removalPolicy: removalPolicyOf(config),
    });
    const firehoseRole = new Role(this, 'AnalyticsFirehoseRole', {
      roleName: `spur-${env}-analytics-firehose`,
      description: `spur-${env}-analytics: Firehose delivery to the Iceberg tables`,
      assumedBy: new ServicePrincipal('firehose.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    });
    const allow = (actions: string[], resources: string[]) =>
      firehoseRole.addToPrincipalPolicy(
        new PolicyStatement({ effect: Effect.ALLOW, actions, resources }),
      );
    allow(
      ['glue:GetDatabase', 'glue:GetTable', 'glue:UpdateTable'],
      [glue('catalog'), glue(`database/${this.databaseName}`), ...tableArns],
    );
    allow(
      ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'],
      [this.bucket.bucketArn],
    );
    allow(
      ['s3:AbortMultipartUpload', 's3:GetObject', 's3:PutObject', 's3:DeleteObject'],
      [`${this.bucket.bucketArn}/${WAREHOUSE}*`, `${this.bucket.bucketArn}/${ERRORS}*`],
    );
    grantKey(firehoseRole, keyRef, { decrypt: ['s3'], generate: ['s3'] });
    allow(
      ['logs:PutLogEvents'],
      [
        `arn:${Aws.PARTITION}:logs:${this.region}:${this.account}:log-group:${deliveryLogGroup}:log-stream:${DELIVERY_LOG_STREAM}`,
      ],
    );

    // Each row names its table; the database is fixed (JQ, Firehose's metadata extraction).
    const route = `{destinationDatabaseName:"${this.databaseName}",destinationTableName:.destination_table,operation:"insert"}`;
    const stream = new CfnDeliveryStream(this, 'AnalyticsStream', {
      deliveryStreamName: `spur-${env}-analytics`,
      deliveryStreamType: 'DirectPut',
      deliveryStreamEncryptionConfigurationInput: {
        keyType: 'CUSTOMER_MANAGED_CMK',
        keyArn: key.keyArn,
      },
      icebergDestinationConfiguration: {
        roleArn: firehoseRole.roleArn,
        appendOnly: true,
        catalogConfiguration: { catalogArn: glue('catalog') },
        destinationTableConfigurationList: Object.keys(ANALYTICS_COLUMNS).map((name) => ({
          destinationDatabaseName: this.databaseName,
          destinationTableName: name,
          s3ErrorOutputPrefix: `${ERRORS}${name}/`,
        })),
        bufferingHints: {
          intervalInSeconds: cfg.bufferIntervalSeconds,
          sizeInMBs: cfg.bufferSizeMiB,
        },
        processingConfiguration: {
          enabled: true,
          processors: [
            {
              type: 'MetadataExtraction',
              parameters: [
                { parameterName: 'MetadataExtractionQuery', parameterValue: route },
                { parameterName: 'JsonParsingEngine', parameterValue: 'JQ-1.6' },
              ],
            },
          ],
        },
        s3BackupMode: 'FailedDataOnly',
        s3Configuration: {
          bucketArn: this.bucket.bucketArn,
          roleArn: firehoseRole.roleArn,
          errorOutputPrefix: ERRORS,
          encryptionConfiguration: { kmsEncryptionConfig: { awskmsKeyArn: key.keyArn } },
        },
        cloudWatchLoggingOptions: {
          enabled: true,
          logGroupName: logGroup.logGroupName,
          logStreamName: logStream.logStreamName,
        },
      },
    });
    // The role's policy must exist before Firehose checks it at creation.
    stream.node.addDependency(firehoseRole);
    for (const child of this.node.children) {
      if (child instanceof CfnTable) stream.node.addDependency(child);
    }

    // The forwarder, outside the VPC, allowed only PutRecordBatch on this stream (AC5).
    this.function = new SpurFunction(this, 'Analytics', {
      config,
      name: 'analytics',
      description: 'Tracking table stream to Data Firehose (WP-609)',
      entry: ANALYTICS_FUNCTION_ENTRY,
      code: props.functionCode,
      size: config.functions.analytics,
      environment: {
        SPUR_RUNTIME: 'aws',
        SPUR_AWS_REGION: config.region,
        SPUR_FIREHOSE_STREAM: stream.ref,
      },
    });
    const role = this.function.role;
    role.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['firehose:PutRecordBatch'],
        resources: [stream.attrArn],
      }),
    );
    const dlq = encryptedQueue(this, 'AnalyticsDlq', key.keyArn, {
      queueName: `spur-${env}-analytics-dlq`,
      retentionPeriod: DLQ_RETENTION,
    });
    const streamArn = props.trackingTable.tableStreamArn;
    if (streamArn === undefined) throw new Error('the tracking table has no stream');
    // Imported without its key, so the event source adds no grant to the key policy.
    const source = Table.fromTableAttributes(this, 'TrackingStream', {
      tableArn: props.trackingTable.tableArn,
      tableStreamArn: streamArn,
    });
    this.function.function.addEventSource(
      new DynamoEventSource(source, {
        startingPosition: StartingPosition.TRIM_HORIZON,
        batchSize: cfg.stream.batchSize,
        maxBatchingWindow: Duration.seconds(cfg.stream.maxBatchingWindowSeconds),
        reportBatchItemFailures: true,
        bisectBatchOnError: true,
        retryAttempts: cfg.stream.retryAttempts,
        onFailure: new SqsDlq(dlq),
      }),
    );
    // The stream (through DynamoDB) and its on-failure DLQ, whose key is set on the L1 queue.
    grantKey(role, keyRef, { decrypt: ['dynamodb', 'sqs'], generate: ['sqs'] });

    // Athena: enforced settings, results encrypted with the key, a scan limit per query (AC6).
    const workGroup = new CfnWorkGroup(this, 'AnalyticsWorkGroup', {
      name: `spur-${env}-analytics`,
      description: `spur ${env} analytics reports (WP-609)`,
      state: 'ENABLED',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: cfg.bytesScannedCutoffBytes,
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: {
          outputLocation: `s3://${this.bucket.bucketName}/${RESULTS}`,
          expectedBucketOwner: this.account,
          encryptionConfiguration: { encryptionOption: 'SSE_KMS', kmsKey: key.keyArn },
        },
      },
    });
    // NFR-10 (WP-608c): the CUR 2.0 export into this bucket and its Athena table.
    const cost = new CostReport(this, 'CostReport', {
      envName: env,
      bucket: this.bucket,
      databaseName: this.databaseName,
    });
    cost.node.addDependency(database);

    const query = new CfnNamedQuery(this, 'DailyDocumentsByPartner', {
      name: 'daily-documents-by-partner',
      description: 'Documents per tenant, partner and status for one day (WP-609)',
      database: this.databaseName,
      workGroup: workGroup.ref,
      queryString: readFileSync(join(REPO_ROOT, SAMPLE_QUERY_FILE), 'utf8'),
    });
    query.node.addDependency(workGroup, database);
  }
}
