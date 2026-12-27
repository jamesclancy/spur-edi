import { Stack } from 'aws-cdk-lib';
import { CfnExport } from 'aws-cdk-lib/aws-bcmdataexports';
import { CfnTable } from 'aws-cdk-lib/aws-glue';
import { Effect, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { analyticsBucketName, DATA_EXPORT_SERVICES } from './common.ts';

/** The bucket prefix of the export (no trailing slash: Data Exports adds one). */
export const COST_EXPORT_PREFIX = 'cost';
/** The Glue table `spur-cost daily` queries (`tools/cost-report`). */
export const COST_TABLE = 'cost_and_usage';
/** The export's name; its files sit under `cost/<name>/data/BILLING_PERIOD=<yyyy-MM>/`. */
export const costExportName = (env: string): string => `spur-${env}-cur`;

/**
 * The CUR 2.0 columns the export keeps: enough for cost per day and `spur:component` (NFR-10).
 * Cost allocation tags arrive in `resource_tags` as `user_<tag>` keys (Q-869).
 */
export const COST_COLUMNS: readonly (readonly [name: string, type: string])[] = [
  ['line_item_usage_start_date', 'timestamp'],
  ['line_item_unblended_cost', 'double'],
  ['line_item_product_code', 'string'],
  ['line_item_line_item_type', 'string'],
  ['resource_tags', 'map<string,string>'],
];

export interface CostReportProps {
  readonly envName: string;
  readonly bucket: IBucket;
  readonly databaseName: string;
}

/**
 * NFR-10 (WP-608c deliverable 1): a CUR 2.0 data export, daily and in Parquet, into the analytics
 * bucket (SSE-KMS with the environment key by the bucket's default), and a Glue table over it
 * with partition projection on the billing period, so Athena needs no crawler. Cost allocation
 * tags (`spur:env`, `spur:component`) must be activated in the account first (G6 checklist).
 */
export class CostReport extends Construct {
  readonly exportName: string;

  constructor(scope: Construct, id: string, props: CostReportProps) {
    super(scope, id);
    const { account: stackAccount, region: stackRegion } = Stack.of(this);
    // Data Exports runs in us-east-1 only (Q-869); the committed configs all use it.
    if (stackRegion !== 'us-east-1') {
      throw new Error(`the CUR 2.0 export is created in us-east-1 (found ${stackRegion})`);
    }
    this.exportName = costExportName(props.envName);
    const bucket = props.bucket;

    // AWS's documented bucket policy for Data Exports, narrowed to cost/: the service may put
    // objects there, for this account's exports only.
    bucket.addToResourcePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        principals: DATA_EXPORT_SERVICES.map((s) => new ServicePrincipal(s)),
        actions: ['s3:PutObject'],
        resources: [bucket.arnForObjects(`${COST_EXPORT_PREFIX}/*`)],
        conditions: {
          StringEquals: { 'aws:SourceAccount': stackAccount },
          ArnLike: {
            'aws:SourceArn': `arn:aws:bcm-data-exports:us-east-1:${stackAccount}:export/*`,
          },
        },
      }),
    );

    const exp = new CfnExport(this, 'Export', {
      export: {
        name: this.exportName,
        description: `spur ${props.envName}: CUR 2.0 for cost per million documents (NFR-10)`,
        dataQuery: {
          queryStatement: `SELECT ${COST_COLUMNS.map(([n]) => n).join(', ')} FROM COST_AND_USAGE_REPORT`,
          tableConfigurations: {
            COST_AND_USAGE_REPORT: {
              TIME_GRANULARITY: 'DAILY',
              INCLUDE_RESOURCES: 'FALSE',
              INCLUDE_MANUAL_DISCOUNT_COMPATIBILITY: 'FALSE',
              INCLUDE_SPLIT_COST_ALLOCATION_DATA: 'FALSE',
            },
          },
        },
        destinationConfigurations: {
          s3Destination: {
            s3Bucket: bucket.bucketName,
            s3BucketOwner: stackAccount,
            s3Prefix: COST_EXPORT_PREFIX,
            s3Region: stackRegion,
            s3OutputConfigurations: {
              compression: 'PARQUET',
              format: 'PARQUET',
              outputType: 'CUSTOM',
              overwrite: 'OVERWRITE_REPORT',
            },
          },
        },
        refreshCadence: { frequency: 'SYNCHRONOUS' },
      },
    });
    // The export checks the bucket policy when it is created.
    if (bucket.policy !== undefined) exp.node.addDependency(bucket.policy);

    // The bucket's fixed name, so the location is a literal Athena and the test can read.
    const location = `s3://${analyticsBucketName(props.envName)}/${COST_EXPORT_PREFIX}/${this.exportName}/data/`;
    new CfnTable(this, 'Table', {
      catalogId: stackAccount,
      databaseName: props.databaseName,
      tableInput: {
        name: COST_TABLE,
        description: 'CUR 2.0 daily export (WP-608c, NFR-10)',
        tableType: 'EXTERNAL_TABLE',
        partitionKeys: [{ name: 'billing_period', type: 'string' }],
        parameters: {
          classification: 'parquet',
          'projection.enabled': 'true',
          'projection.billing_period.type': 'date',
          'projection.billing_period.format': 'yyyy-MM',
          'projection.billing_period.range': '2026-01,NOW',
          'projection.billing_period.interval': '1',
          'projection.billing_period.interval.unit': 'MONTHS',
          'storage.location.template': `${location}BILLING_PERIOD=\${billing_period}/`,
        },
        storageDescriptor: {
          location,
          inputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe',
          },
          columns: COST_COLUMNS.map(([name, type]) => ({ name, type })),
        },
      },
    });
  }
}
