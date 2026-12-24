import {
  CreateTableCommand,
  DescribeTableCommand,
  type DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { describe, expect, it } from 'vitest';
import { bootstrapTrackingTable, createTableInput } from '../src/bootstrap.ts';

const notFound = () => new ResourceNotFoundException({ message: 'missing', $metadata: {} });

function fakeClient(script: (command: unknown, describes: number) => unknown): {
  client: DynamoDBClient;
  sent: string[];
} {
  const sent: string[] = [];
  let describes = 0;
  const client = {
    send: async (command: unknown) => {
      sent.push((command as object).constructor.name);
      if (command instanceof DescribeTableCommand) describes++;
      const result = script(command, describes);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as DynamoDBClient;
  return { client, sent };
}

describe('section 7 local table bootstrap from table.ts', () => {
  it('section 7 CR-035 CreateTable input has the keys, five GSIs, streams and on-demand billing', () => {
    const input = createTableInput('t1');
    expect(input).toMatchObject({
      TableName: 't1',
      BillingMode: 'PAY_PER_REQUEST',
      StreamSpecification: { StreamEnabled: true, StreamViewType: 'NEW_AND_OLD_IMAGES' },
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
    });
    expect(input.GlobalSecondaryIndexes?.map((i) => i.IndexName)).toEqual([
      'GSI1',
      'GSI2',
      'GSI3',
      'GSI4',
      'GSI5',
    ]);
    expect(input.AttributeDefinitions).toHaveLength(12);
    expect(input.GlobalSecondaryIndexes?.find((i) => i.IndexName === 'GSI5')).toMatchObject({
      KeySchema: [
        { AttributeName: 'GSI5PK', KeyType: 'HASH' },
        { AttributeName: 'GSI5SK', KeyType: 'RANGE' },
      ],
      Projection: { ProjectionType: 'ALL' },
    });
  });

  it('section 7 creates a missing table, waits for it and turns on TTL', async () => {
    const { client, sent } = fakeClient((command, describes) => {
      if (command instanceof DescribeTableCommand) {
        return describes === 1 ? notFound() : { Table: { TableStatus: 'ACTIVE' } };
      }
      if (command instanceof UpdateTimeToLiveCommand) {
        expect(command.input.TimeToLiveSpecification).toEqual({
          AttributeName: 'ttl',
          Enabled: true,
        });
      }
      return {};
    });
    expect(await bootstrapTrackingTable(client, 't1')).toBe(true);
    expect(sent).toEqual([
      'DescribeTableCommand',
      'CreateTableCommand',
      'DescribeTableCommand',
      'UpdateTimeToLiveCommand',
    ]);
  });

  it('CR-033 CR-035 an existing table without GSI4 and GSI5 gains each by UpdateTable', async () => {
    const indexes = ['GSI1', 'GSI2', 'GSI3'].map((IndexName) => ({ IndexName }));
    const updates: unknown[] = [];
    const { client, sent } = fakeClient((command) => {
      if (command instanceof UpdateTableCommand) updates.push(command.input);
      return { Table: { GlobalSecondaryIndexes: indexes } };
    });
    expect(await bootstrapTrackingTable(client, 't1')).toBe(false);
    expect(sent).toEqual(['DescribeTableCommand', 'UpdateTableCommand', 'UpdateTableCommand']);
    expect(updates).toEqual(
      ['GSI4', 'GSI5'].map((index) =>
        expect.objectContaining({
          AttributeDefinitions: [
            { AttributeName: `${index}PK`, AttributeType: 'S' },
            { AttributeName: `${index}SK`, AttributeType: 'S' },
          ],
          GlobalSecondaryIndexUpdates: [{ Create: expect.objectContaining({ IndexName: index }) }],
        }),
      ),
    );
  });

  it('section 7 leaves an existing table alone and rethrows other errors', async () => {
    const all = ['GSI1', 'GSI2', 'GSI3', 'GSI4', 'GSI5'].map((IndexName) => ({ IndexName }));
    const existing = fakeClient(() => ({ Table: { GlobalSecondaryIndexes: all } }));
    expect(await bootstrapTrackingTable(existing.client, 't1')).toBe(false);
    expect(existing.sent).toEqual(['DescribeTableCommand']);
    const raced = fakeClient((command) =>
      command instanceof DescribeTableCommand
        ? notFound()
        : command instanceof CreateTableCommand
          ? new ResourceInUseException({ message: 'exists', $metadata: {} })
          : {},
    );
    expect(await bootstrapTrackingTable(raced.client, 't1')).toBe(false);
    await expect(
      bootstrapTrackingTable(fakeClient(() => new Error('boom')).client, 't1'),
    ).rejects.toThrow('boom');
    const createFails = fakeClient((command) =>
      command instanceof DescribeTableCommand ? notFound() : new Error('denied'),
    );
    await expect(bootstrapTrackingTable(createFails.client, 't1')).rejects.toThrow('denied');
  });
});
