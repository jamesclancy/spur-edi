import { type IndexName, TRACKING_TABLE } from '@spur/tracking';
import { Duration } from 'aws-cdk-lib';
import { Effect, type IGrantable, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import {
  type CfnQueue,
  type IQueue,
  Queue,
  QueueEncryption,
  type QueueProps,
} from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** Item and query actions the engine uses on the tracking table (`DynamoItemTable`). */
export const TABLE_ACTIONS = [
  'dynamodb:GetItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DeleteItem',
  'dynamodb:BatchWriteItem',
  'dynamodb:ConditionCheckItem',
  'dynamodb:Query',
];

/** The services that use the environment key on a role's behalf (`kms:ViaService`). */
export type KeyService = 'sqs' | 's3' | 'dynamodb' | 'secretsmanager';

/**
 * A role's use of the environment key: `kms:Decrypt` through the services it reads from, and
 * `kms:GenerateDataKey` through the services it writes to (SSE-KMS on SQS and S3). Nothing else:
 * no Encrypt, ReEncrypt or DescribeKey, and never the key directly.
 */
export interface KeyUse {
  readonly decrypt: readonly KeyService[];
  readonly generate?: readonly KeyService[];
}

/** The environment key, by ARN, and the region its `kms:ViaService` conditions name. */
export interface KeyRef {
  readonly keyArn: string;
  readonly region: string;
}

const allow = (grantee: IGrantable, statement: ConstructorParameters<typeof PolicyStatement>[0]) =>
  grantee.grantPrincipal.addToPrincipalPolicy(
    new PolicyStatement({ effect: Effect.ALLOW, ...statement }),
  );

export function grantKey(grantee: IGrantable, key: KeyRef, use: KeyUse): void {
  const via = (services: readonly KeyService[]) => ({
    StringEquals: {
      'kms:ViaService': services.map((service) => `${service}.${key.region}.amazonaws.com`),
    },
  });
  allow(grantee, {
    actions: ['kms:Decrypt'],
    resources: [key.keyArn],
    conditions: via(use.decrypt),
  });
  if (use.generate !== undefined && use.generate.length > 0) {
    allow(grantee, {
      actions: ['kms:GenerateDataKey'],
      resources: [key.keyArn],
      conditions: via(use.generate),
    });
  }
}

/** The table's item actions, and queries on every index or on the named ones. */
export function grantTable(
  grantee: IGrantable,
  tableArn: string,
  indexes: 'all' | readonly IndexName[],
  options: { readonly scan?: boolean } = {},
): void {
  const known = new Set(TRACKING_TABLE.indexes.map((i) => i.name));
  const indexArns =
    indexes === 'all'
      ? [`${tableArn}/index/*`]
      : indexes.map((name) => {
          if (!known.has(name)) throw new Error(`the tracking table has no index ${name}`);
          return `${tableArn}/index/${name}`;
        });
  // Scan only for the API's counter lists (SPEC-Q-024).
  allow(grantee, {
    actions: options.scan === true ? [...TABLE_ACTIONS, 'dynamodb:Scan'] : TABLE_ACTIONS,
    resources: [tableArn],
  });
  allow(grantee, { actions: ['dynamodb:Query'], resources: indexArns });
}

export function grantSend(grantee: IGrantable, queue: IQueue): void {
  allow(grantee, {
    actions: ['sqs:SendMessage', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl'],
    resources: [queue.queueArn],
  });
}

/**
 * A queue encrypted with the environment key. The key is set on the L1 resource so that CDK's
 * queue grants add no unconditioned KMS statements; each role's key use is granted by
 * `grantKey`, through the services it uses.
 */
export function encryptedQueue(
  scope: Construct,
  id: string,
  keyArn: string,
  props: QueueProps,
): Queue {
  const queue = new Queue(scope, id, {
    ...props,
    encryption: QueueEncryption.UNENCRYPTED,
    enforceSSL: true,
  });
  const cfn = queue.node.defaultChild as CfnQueue;
  cfn.addPropertyDeletionOverride('SqsManagedSseEnabled');
  cfn.kmsMasterKeyId = keyArn;
  cfn.kmsDataKeyReusePeriodSeconds = 300;
  return queue;
}

/** Section 4: dead-letter queues keep messages for 14 days. */
export const DLQ_RETENTION = Duration.days(14);
