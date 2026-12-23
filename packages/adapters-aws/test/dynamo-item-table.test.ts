import {
  TransactionCanceledException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import {
  type DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type { TrackingChangeRecord } from '@spur/search';
import { cancellationReasons, isWriteConflict } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { DynamoItemTable } from '../src/index.ts';

const key = { PK: 'p', SK: 's' };

// DynamoDB Local does not reproduce transaction conflicts, so a fake client throws them.
function table(
  send: (command: { input: unknown }) => unknown,
  onChange?: (records: TrackingChangeRecord[]) => void,
): DynamoItemTable {
  const client = { send: async (c: { input: unknown }) => send(c) };
  return new DynamoItemTable({
    tableName: 't',
    client: client as unknown as DynamoDBDocumentClient,
    ...(onChange === undefined ? {} : { onChange }),
  });
}
const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe('REQ-TRK-003 DynamoItemTable conflicts and snapshots', () => {
  it('REQ-TRK-003 a plain write that meets a transaction is a write conflict', async () => {
    const busy = table(() => {
      throw new TransactionConflictException({ message: 'busy', $metadata: {} });
    });
    for (const write of [busy.put({ ...key }), busy.update(key, {}), busy.delete(key)]) {
      const error = await rejection(write);
      expect(isWriteConflict(error)).toBe(true);
      expect(error).toMatchObject({ code: 'INTERNAL' });
    }
  });

  it('REQ-TRK-003 transactGet keeps the key order and reports missing items as null', async () => {
    const sent: unknown[] = [];
    const reads = table((c) => {
      sent.push(c.input);
      return { Responses: [{}, { Item: { ...key, pending: 1 } }] };
    });
    const other = { PK: 'p', SK: 'other' };
    expect(await reads.transactGet([other, key])).toEqual([null, { ...key, pending: 1 }]);
    expect(sent).toEqual([
      {
        TransactItems: [
          { Get: { TableName: 't', Key: other } },
          { Get: { TableName: 't', Key: key } },
        ],
      },
    ]);
    expect(await reads.transactGet([])).toEqual([]);
    expect(sent).toHaveLength(1);
    const many = Array.from({ length: 101 }, () => key);
    await expect(reads.transactGet(many)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-TRK-003 a canceled snapshot carries its reasons', async () => {
    const busy = table(() => {
      throw new TransactionCanceledException({
        message: 'canceled',
        $metadata: {},
        CancellationReasons: [{ Code: 'TransactionConflict' }],
      });
    });
    expect(cancellationReasons(await rejection(busy.transactGet([key])))).toEqual([
      'TransactionConflict',
    ]);
  });
});

describe('WP-315 AC12 images of transactional updates', () => {
  const update = { update: key, changes: { add: { v: 1 } } };

  it('AC12 reads updated items back only when somebody listens', async () => {
    const sent: unknown[] = [];
    const send = (c: { input: unknown }) => {
      sent.push(c);
      return c instanceof GetCommand ? { Item: { ...key, v: 2 } } : {};
    };
    await table(send).transact([update]);
    expect(sent).toEqual([expect.any(TransactWriteCommand)]);

    const records: TrackingChangeRecord[] = [];
    await table(send, (r) => records.push(...r)).transact([update]);
    expect(records).toEqual([{ eventName: 'MODIFY', keys: key, newImage: { ...key, v: 2 } }]);
    expect(sent.at(-1)).toMatchObject({ input: { Key: key, ConsistentRead: true } });
  });

  it('AC12 a failed read-back does not fail the committed write', async () => {
    const records: TrackingChangeRecord[] = [];
    const send = (c: { input: unknown }) => {
      if (c instanceof GetCommand) throw new Error('down');
      return {};
    };
    await table(send, (r) => records.push(...r)).transact([update]);
    expect(records).toEqual([{ eventName: 'MODIFY', keys: key }]);
  });
});
