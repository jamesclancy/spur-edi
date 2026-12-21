import {
  CreateTableCommand,
  DescribeTableCommand,
  type DynamoDBClient,
  ResourceInUseException,
  ResourceNotFoundException,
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
  it('section 7 CreateTable input has the keys, three GSIs, streams and on-demand billing', () => {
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
    expect(input.GlobalSecondaryIndexes?.map((i) => i.IndexName)).toEqual(['GSI1', 'GSI2', 'GSI3']);
    expect(input.AttributeDefinitions).toHaveLength(8);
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

  it('section 7 leaves an existing table alone and rethrows other errors', async () => {
    expect(await bootstrapTrackingTable(fakeClient(() => ({ Table: {} })).client, 't1')).toBe(
      false,
    );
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
