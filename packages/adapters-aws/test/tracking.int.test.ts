import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { TestClock } from '@spur/adapters-local';
import { describeTrackingStore } from '@spur/ports/contract';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { bootstrapTrackingTable, createDynamoTrackingStore } from '../src/index.ts';

// DynamoDB Local accepts any credentials; these are placeholders, not secrets.
const clientConfig = {
  endpoint: inject('dynamoEndpoint'),
  region: 'local',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
};
const tableName = `spur-tracking-${randomUUID()}`;

beforeAll(async () => {
  await bootstrapTrackingTable(new DynamoDBClient(clientConfig), tableName);
});

describe('WP-010 AC4 DynamoDB Local bootstrap', () => {
  it('REQ-ARC-003 bootstrap creates the table once', async () => {
    expect(await bootstrapTrackingTable(new DynamoDBClient(clientConfig), tableName)).toBe(false);
  });
});

describeTrackingStore('DynamoDB adapter against DynamoDB Local', async () => {
  // Start at the wall clock so TTL values are never in the real past.
  const clock = new TestClock(new Date());
  return {
    store: createDynamoTrackingStore({ tableName, clientConfig, clock }),
    now: () => clock.now(),
    advanceSeconds: async (s) => clock.advanceSeconds(s),
  };
});
