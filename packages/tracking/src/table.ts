import { SpurError } from '@spur/domain';
import type { IndexName } from './keys.ts';

// The section 7 tracking table as data. The local bootstrap (packages/adapters-aws) and the CDK
// stack (WP-601) both build the table from this one definition.

export interface IndexDefinition {
  name: IndexName;
  partitionKey: string;
  sortKey: string;
  /** Items without the partition-key attribute are not indexed (sparse index). */
  projection: 'ALL';
}

export interface TableDefinition {
  partitionKey: 'PK';
  sortKey: 'SK';
  /** Every key attribute is a string. */
  attributeType: 'S';
  indexes: readonly IndexDefinition[];
  /** Epoch seconds; DynamoDB deletes the item some time after it passes. */
  ttlAttribute: 'ttl';
  stream: 'NEW_AND_OLD_IMAGES';
  billingMode: 'PAY_PER_REQUEST';
  pointInTimeRecovery: true;
}

export const TRACKING_TABLE: TableDefinition = {
  partitionKey: 'PK',
  sortKey: 'SK',
  attributeType: 'S',
  indexes: [
    // Ack match: outbound artifacts by partner and control reference.
    { name: 'GSI1', partitionKey: 'GSI1PK', sortKey: 'GSI1SK', projection: 'ALL' },
    // Ack due: items with ackState = expected, by hour bucket and shard.
    { name: 'GSI2', partitionKey: 'GSI2PK', sortKey: 'GSI2SK', projection: 'ALL' },
    // Stuck leases: items in processing, by shard and leaseUntil.
    { name: 'GSI3', partitionKey: 'GSI3PK', sortKey: 'GSI3SK', projection: 'ALL' },
    // Run list (CR-033): run items only, by tenant and startedAt.
    { name: 'GSI4', partitionKey: 'GSI4PK', sortKey: 'GSI4SK', projection: 'ALL' },
    // Queued safety net (CR-035): items in queued, by shard and updatedAt.
    { name: 'GSI5', partitionKey: 'GSI5PK', sortKey: 'GSI5SK', projection: 'ALL' },
  ],
  ttlAttribute: 'ttl',
  stream: 'NEW_AND_OLD_IMAGES',
  billingMode: 'PAY_PER_REQUEST',
  pointInTimeRecovery: true,
};

export function indexDefinition(name: IndexName): IndexDefinition {
  const index = TRACKING_TABLE.indexes.find((i) => i.name === name);
  if (index === undefined) {
    throw new SpurError('INTERNAL', `Unknown index ${name}`, { details: { index: name } });
  }
  return index;
}
