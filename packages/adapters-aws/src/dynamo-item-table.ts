import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  type DynamoDBClientConfig,
  TransactionCanceledException,
  TransactionConflictException,
} from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactGetCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { SpurError } from '@spur/domain';
import type { Clock, TrackingStore } from '@spur/ports';
import type { TrackingChangeRecord } from '@spur/search';
import {
  type CancellationReason,
  type Condition,
  conditionFailed,
  createTrackingStore,
  type IndexQueryRequest,
  type Item,
  type ItemKey,
  type ItemTable,
  indexDefinition,
  MAX_BATCH_ITEMS,
  MAX_TRANSACT_ITEMS,
  type Page,
  type QueryRequest,
  type Retention,
  type ScanPrefixRequest,
  type TransactOp,
  tooManyItems,
  transactionCanceled,
  type Update,
  writeConflict,
} from '@spur/tracking';
import {
  conditionExpression,
  Placeholders,
  placeholderInput,
  unwrapNumber,
  updateExpression,
} from './expressions.ts';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export interface DynamoItemTableOptions {
  tableName: string;
  /** A document client; built from `clientConfig` when absent. */
  client?: DynamoDBDocumentClient;
  /** Region, endpoint (for DynamoDB Local) and credentials. */
  clientConfig?: DynamoDBClientConfig;
  /**
   * Receives the records of each committed write, for the in-process indexer (section 4); in AWS,
   * DynamoDB Streams does this. The write waits for a returned promise (back-pressure). It must
   * not throw or reject: the write is committed by then.
   *
   * `put` and `delete` carry the old image, `update` only the new one. A transaction returns no
   * images, so its updated items are read back: such an image can be newer than the write, never
   * older, and is missing when the item is gone or the read fails. A batch or transaction cannot
   * tell a replaced item from a new one, so its puts are `INSERT`.
   */
  onChange?: (records: TrackingChangeRecord[]) => void | Promise<void>;
}

/** A document client that keeps large integers exact and drops undefined attributes. */
export function createDocumentClient(
  config: DynamoDBClientConfig | DynamoDBClient = {},
): DynamoDBDocumentClient {
  const client = config instanceof DynamoDBClient ? config : new DynamoDBClient(config);
  return DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
    unmarshallOptions: { wrapNumbers: unwrapNumber },
  });
}

const BATCH_RETRIES = 8;

function itemKey(item: Item): ItemKey {
  return { PK: item.PK as string, SK: item.SK as string };
}

function inserted(item: Item): TrackingChangeRecord {
  return { eventName: 'INSERT', keys: itemKey(item), newImage: item };
}

function mapError(error: unknown): unknown {
  if (error instanceof ConditionalCheckFailedException) return conditionFailed();
  if (error instanceof TransactionConflictException) return writeConflict();
  if (error instanceof TransactionCanceledException) {
    const reasons: CancellationReason[] = (error.CancellationReasons ?? []).map(
      (r) => r.Code ?? 'None',
    );
    return transactionCanceled(reasons);
  }
  return error;
}

/** ItemTable over one DynamoDB table (AWS or DynamoDB Local) with the AWS SDK v3. */
export class DynamoItemTable implements ItemTable {
  readonly #client: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #onChange: DynamoItemTableOptions['onChange'];

  constructor(options: DynamoItemTableOptions) {
    this.#onChange = options.onChange;
    this.#table = options.tableName;
    this.#client = options.client ?? createDocumentClient(options.clientConfig);
  }

  async #send<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw mapError(error);
    }
  }

  async #emit(records: TrackingChangeRecord[]): Promise<void> {
    if (records.length > 0) await this.#onChange?.(records);
  }

  /** What a transaction committed for one operation; a condition check changes nothing. */
  async #transactChange(op: TransactOp): Promise<TrackingChangeRecord[]> {
    if ('put' in op) return [inserted(op.put)];
    if ('delete' in op) return [{ eventName: 'REMOVE', keys: op.delete }];
    if (!('update' in op)) return [];
    // The write is committed, so a failed read must not make it look failed.
    const newImage = await this.get(op.update).catch(() => null);
    return [{ eventName: 'MODIFY', keys: op.update, ...(newImage === null ? {} : { newImage }) }];
  }

  /** Asks a put or delete for the old image, only when somebody listens. */
  #returnOld(): { ReturnValues?: 'ALL_OLD' } {
    return this.#onChange === undefined ? {} : { ReturnValues: 'ALL_OLD' };
  }

  #condition(condition: Condition | undefined, p: Placeholders): { ConditionExpression?: string } {
    return condition === undefined
      ? {}
      : { ConditionExpression: conditionExpression(condition, p) };
  }

  async get(key: ItemKey): Promise<Item | null> {
    const out = await this.#send(() =>
      this.#client.send(
        new GetCommand({
          TableName: this.#table,
          Key: { PK: key.PK, SK: key.SK },
          ConsistentRead: true,
        }),
      ),
    );
    return (out.Item as Item | undefined) ?? null;
  }

  async transactGet(keys: ItemKey[]): Promise<(Item | null)[]> {
    if (keys.length > MAX_TRANSACT_ITEMS)
      throw tooManyItems('transaction', keys.length, MAX_TRANSACT_ITEMS);
    if (keys.length === 0) return [];
    const out = await this.#send(() =>
      this.#client.send(
        new TransactGetCommand({
          TransactItems: keys.map(({ PK, SK }) => ({
            Get: { TableName: this.#table, Key: { PK, SK } },
          })),
        }),
      ),
    );
    return keys.map((_, i) => (out.Responses?.[i]?.Item as Item | undefined) ?? null);
  }

  async put(item: Item, condition?: Condition): Promise<void> {
    const p = new Placeholders();
    const cond = this.#condition(condition, p);
    const out = await this.#send(() =>
      this.#client.send(
        new PutCommand({
          TableName: this.#table,
          Item: item,
          ...cond,
          ...placeholderInput(p),
          ...this.#returnOld(),
        }),
      ),
    );
    const oldImage = out.Attributes as Item | undefined;
    await this.#emit([
      oldImage === undefined
        ? inserted(item)
        : { ...inserted(item), eventName: 'MODIFY', oldImage },
    ]);
  }

  async update(key: ItemKey, changes: Update, condition?: Condition): Promise<Item> {
    const p = new Placeholders();
    const update = updateExpression(changes, p);
    const cond = this.#condition(condition, p);
    const out = await this.#send(() =>
      this.#client.send(
        new UpdateCommand({
          TableName: this.#table,
          Key: { PK: key.PK, SK: key.SK },
          ...(update === undefined ? {} : { UpdateExpression: update }),
          ...cond,
          ...placeholderInput(p),
          ReturnValues: 'ALL_NEW',
        }),
      ),
    );
    const newImage = (out.Attributes as Item | undefined) ?? { PK: key.PK, SK: key.SK };
    await this.#emit([{ eventName: 'MODIFY', keys: key, newImage }]);
    return newImage;
  }

  async delete(key: ItemKey, condition?: Condition): Promise<void> {
    const p = new Placeholders();
    const cond = this.#condition(condition, p);
    const out = await this.#send(() =>
      this.#client.send(
        new DeleteCommand({
          TableName: this.#table,
          Key: { PK: key.PK, SK: key.SK },
          ...cond,
          ...placeholderInput(p),
          ...this.#returnOld(),
        }),
      ),
    );
    const oldImage = out.Attributes as Item | undefined;
    if (oldImage !== undefined) await this.#emit([{ eventName: 'REMOVE', keys: key, oldImage }]);
  }

  async query(request: QueryRequest): Promise<Page<Item>> {
    const p = new Placeholders();
    let expression = `${p.name('PK')} = ${p.value(request.pk)}`;
    if (request.skPrefix !== undefined && request.skPrefix !== '') {
      expression += ` AND begins_with(${p.name('SK')}, ${p.value(request.skPrefix)})`;
    }
    const out = await this.#send(() =>
      this.#client.send(
        new QueryCommand({
          TableName: this.#table,
          KeyConditionExpression: expression,
          ...placeholderInput(p),
          Limit: request.limit,
          ConsistentRead: true,
          ...(request.startKey === undefined ? {} : { ExclusiveStartKey: request.startKey }),
        }),
      ),
    );
    return this.#page(out.Items, out.LastEvaluatedKey);
  }

  async queryIndex(request: IndexQueryRequest): Promise<Page<Item>> {
    const index = indexDefinition(request.index);
    const p = new Placeholders();
    let expression = `${p.name(index.partitionKey)} = ${p.value(request.pk)}`;
    const sk = () => p.name(index.sortKey);
    const { skAtLeast, skBelow } = request;
    if (skAtLeast !== undefined && skBelow !== undefined) {
      // BETWEEN is inclusive. Callers whose sort keys extend the bound (CR-033 run keys
      // `<startedAt>#<runId>` against an instant) never store a key equal to `skBelow`.
      expression += ` AND ${sk()} BETWEEN ${p.value(skAtLeast)} AND ${p.value(skBelow)}`;
    } else if (skBelow !== undefined) {
      expression += ` AND ${sk()} < ${p.value(skBelow)}`;
    } else if (skAtLeast !== undefined) {
      expression += ` AND ${sk()} >= ${p.value(skAtLeast)}`;
    }
    const out = await this.#send(() =>
      this.#client.send(
        new QueryCommand({
          TableName: this.#table,
          IndexName: index.name,
          KeyConditionExpression: expression,
          ...placeholderInput(p),
          Limit: request.limit,
          ...(request.descending === true ? { ScanIndexForward: false } : {}),
          ...(request.startKey === undefined ? {} : { ExclusiveStartKey: request.startKey }),
        }),
      ),
    );
    return this.#page(out.Items, out.LastEvaluatedKey);
  }

  /** Scan with a filter; Limit counts items read before the filter, so keep reading. */
  async scanPrefix(request: ScanPrefixRequest): Promise<Page<Item>> {
    const items: Item[] = [];
    let startKey = request.startKey;
    do {
      const p = new Placeholders();
      const filter = `begins_with(${p.name('PK')}, ${p.value(request.pkPrefix)}) AND ${p.name('SK')} = ${p.value(request.sk)}`;
      const out = await this.#send(() =>
        this.#client.send(
          new ScanCommand({
            TableName: this.#table,
            FilterExpression: filter,
            ...placeholderInput(p),
            Limit: Math.max(request.limit - items.length, 1) * 10,
            ConsistentRead: true,
            ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
          }),
        ),
      );
      for (const item of (out.Items ?? []) as Item[]) {
        if (items.length < request.limit) items.push(item);
      }
      startKey = out.LastEvaluatedKey as Item | undefined;
      if (items.length >= request.limit) {
        const last = items.at(-1) as Item;
        return startKey === undefined
          ? { items }
          : { items, lastKey: { PK: last.PK as string, SK: last.SK as string } };
      }
    } while (startKey !== undefined);
    return { items };
  }

  #page(
    items: Record<string, unknown>[] | undefined,
    lastKey: Record<string, unknown> | undefined,
  ): Page<Item> {
    const page: Page<Item> = { items: (items ?? []) as Item[] };
    if (lastKey !== undefined) page.lastKey = lastKey as Item;
    return page;
  }

  async batchWrite(items: Item[]): Promise<void> {
    if (items.length > MAX_BATCH_ITEMS)
      throw tooManyItems('batch write', items.length, MAX_BATCH_ITEMS);
    if (items.length === 0) return;
    let pending = items.map((Item) => ({ PutRequest: { Item } }));
    for (let attempt = 0; pending.length > 0; attempt++) {
      if (attempt > BATCH_RETRIES) {
        throw new SpurError('INTERNAL', 'Batch write left unprocessed items', {
          details: { unprocessed: pending.length },
        });
      }
      if (attempt > 0) await new Promise((r) => setTimeout(r, 2 ** attempt * 10));
      const out = await this.#send(() =>
        this.#client.send(new BatchWriteCommand({ RequestItems: { [this.#table]: pending } })),
      );
      const left = (out.UnprocessedItems?.[this.#table] ?? []) as typeof pending;
      const isLeft = ({ PK, SK }: Item) =>
        left.some(({ PutRequest: { Item } }) => Item.PK === PK && Item.SK === SK);
      await this.#emit(
        pending.flatMap(({ PutRequest: { Item } }) => (isLeft(Item) ? [] : [inserted(Item)])),
      );
      pending = left;
    }
  }

  async transact(ops: TransactOp[]): Promise<void> {
    if (ops.length > MAX_TRANSACT_ITEMS)
      throw tooManyItems('transaction', ops.length, MAX_TRANSACT_ITEMS);
    const TransactItems = ops.map((op): TransactItem => {
      const p = new Placeholders();
      if ('put' in op) {
        const cond = this.#condition(op.condition, p);
        return { Put: { TableName: this.#table, Item: op.put, ...cond, ...placeholderInput(p) } };
      }
      if ('update' in op) {
        const update = updateExpression(op.changes, p);
        const cond = this.#condition(op.condition, p);
        return {
          Update: {
            TableName: this.#table,
            Key: { PK: op.update.PK, SK: op.update.SK },
            UpdateExpression: update ?? `SET ${p.name('PK')} = ${p.value(op.update.PK)}`,
            ...cond,
            ...placeholderInput(p),
          },
        };
      }
      if ('delete' in op) {
        const cond = this.#condition(op.condition, p);
        return {
          Delete: {
            TableName: this.#table,
            Key: { PK: op.delete.PK, SK: op.delete.SK },
            ...cond,
            ...placeholderInput(p),
          },
        };
      }
      return {
        ConditionCheck: {
          TableName: this.#table,
          Key: { PK: op.check.PK, SK: op.check.SK },
          ConditionExpression: conditionExpression(op.condition, p),
          ...placeholderInput(p),
        },
      };
    });
    await this.#send(() => this.#client.send(new TransactWriteCommand({ TransactItems })));
    if (this.#onChange === undefined) return;
    const changes = await Promise.all(ops.map((op) => this.#transactChange(op)));
    await this.#emit(changes.flat());
  }
}

export interface DynamoTrackingStoreOptions extends DynamoItemTableOptions {
  clock: Clock;
  retention?: Partial<Retention>;
}

/** TrackingStore over DynamoDB; `clientConfig.endpoint` points it at DynamoDB Local. */
export function createDynamoTrackingStore(options: DynamoTrackingStoreOptions): TrackingStore {
  return createTrackingStore({
    table: new DynamoItemTable(options),
    clock: options.clock,
    ...(options.retention === undefined ? {} : { retention: options.retention }),
  });
}
