import { TRACKING_TABLE } from '@spur/tracking';
import { CfnOutput } from 'aws-cdk-lib';
import {
  AttributeType,
  BillingMode,
  ProjectionType,
  StreamViewType,
  Table,
  TableEncryption,
} from 'aws-cdk-lib/aws-dynamodb';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';
import { removalPolicyOf, SpurStack, type SpurStackProps } from './common.ts';

export interface TrackingStackProps extends SpurStackProps {
  readonly key: IKey;
}

const ATTRIBUTE_TYPES = { S: AttributeType.STRING } as const;
const PROJECTIONS = { ALL: ProjectionType.ALL } as const;
const STREAM_VIEWS = { NEW_AND_OLD_IMAGES: StreamViewType.NEW_AND_OLD_IMAGES } as const;
const BILLING_MODES = { PAY_PER_REQUEST: BillingMode.PAY_PER_REQUEST } as const;

/**
 * The section 7 tracking table, built by iterating `TRACKING_TABLE` from packages/tracking, the
 * definition the local bootstrap also uses. No key or index name is typed here (REQ-TRK-001).
 */
export class TrackingStack extends SpurStack {
  readonly table: Table;

  constructor(scope: Construct, id: string, props: TrackingStackProps) {
    super(scope, id, props);
    const { config } = props;
    const definition = TRACKING_TABLE;
    const type = ATTRIBUTE_TYPES[definition.attributeType];

    this.table = new Table(this, 'Table', {
      tableName: `spur-${config.envName}-tracking`,
      partitionKey: { name: definition.partitionKey, type },
      sortKey: { name: definition.sortKey, type },
      timeToLiveAttribute: definition.ttlAttribute,
      stream: STREAM_VIEWS[definition.stream],
      billingMode: BILLING_MODES[definition.billingMode],
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: definition.pointInTimeRecovery,
      },
      encryption: TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.key,
      deletionProtection: config.deletionProtection,
      removalPolicy: removalPolicyOf(config),
    });
    for (const index of definition.indexes) {
      this.table.addGlobalSecondaryIndex({
        indexName: index.name,
        partitionKey: { name: index.partitionKey, type },
        sortKey: { name: index.sortKey, type },
        projectionType: PROJECTIONS[index.projection],
      });
    }

    const streamArn = this.table.tableStreamArn;
    if (streamArn === undefined) throw new Error('the tracking table has no stream');
    const output = (outputId: string, value: string, description: string, name: string) =>
      new CfnOutput(this, outputId, {
        value,
        description,
        exportName: `spur-${config.envName}-${name}`,
      });
    output('TableName', this.table.tableName, 'Tracking table name', 'tracking-table-name');
    output('TableArn', this.table.tableArn, 'Tracking table ARN', 'tracking-table-arn');
    output('StreamArn', streamArn, 'Tracking table stream (indexer)', 'tracking-stream-arn');
  }
}
