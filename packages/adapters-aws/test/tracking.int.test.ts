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

describe('CR-033 listRuns with a forged cursor on DynamoDB Local', () => {
  // apps/api maps exactly these two rejections to BAD_USER_INPUT (WP-504 review); this pins them.
  const store = () =>
    createDynamoTrackingStore({ tableName, clientConfig, clock: new TestClock(new Date()) });
  const tenant = randomUUID();
  const cursorOf = (value: unknown) =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

  it('REQ-API-002 a cursor that is not a key of the index is a ValidationException', async () => {
    const runs = store();
    await runs.createRun(tenant, {
      id: randomUUID(),
      trigger: 'manual',
      startedAt: new Date().toISOString(),
    });
    for (const forged of [{ PK: 'x', SK: 'y' }, { nope: 1 }]) {
      await expect(
        runs.listRuns(tenant, {}, { limit: 1, cursor: cursorOf(forged) }),
      ).rejects.toMatchObject({ name: 'ValidationException' });
    }
  });

  it('REQ-API-002 a cursor that is not a key object is CONFIG_INVALID', async () => {
    await expect(
      store().listRuns(tenant, {}, { limit: 1, cursor: 'not a cursor' }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
