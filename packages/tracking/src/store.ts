import { assertTransition, SpurError, stageSchema } from '@spur/domain';
import type {
  AckDueShard,
  Artifact,
  ArtifactEvent,
  ChildLink,
  Clock,
  ConfigPointer,
  ControlNumber,
  ControlNumberKey,
  CounterAllocation,
  CounterValue,
  FirstWrite,
  InboundSeen,
  KeyPage,
  KeyPageRequest,
  MergeBatch,
  MergeMember,
  NewArtifact,
  NewArtifactEvent,
  NewInboundSeen,
  NewRun,
  Run,
  RunCounterShard,
  RunCounts,
  SideEffects,
  StageResult,
  StateEntry,
  StatusChange,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';
import {
  buildArtifact,
  configPointerSchema,
  controlNumberKeySchema,
  controlNumberSchema,
  counterIdentity,
  counterKeySchema,
  decodeArtifact,
  decodeChildLink,
  decodeConfigPointer,
  decodeControlNumber,
  decodeCounter,
  decodeCounterAllocation,
  decodeEvent,
  decodeInboundSeen,
  decodeMergeBatch,
  decodeMergeMember,
  decodeRun,
  decodeRunCounts,
  decodeStateEntry,
  encodeArtifact,
  encodeChildLink,
  encodeConfigPointer,
  encodeControlNumber,
  encodeCounter,
  encodeCounterAllocation,
  encodeEvent,
  encodeInboundSeen,
  encodeMergeBatch,
  encodeMergeMember,
  encodeRun,
  encodeStateEntry,
  idSchema,
  isoSchema,
  mergeBatchInitSchema,
  mergeMemberSchema,
  newArtifactSchema,
  newEventSchema,
  newInboundSeenSchema,
  newRunSchema,
  parseInput,
  type Retention,
  retentionSchema,
  runCountsDeltaSchema,
  stageResultSchema,
  stateInputSchema,
  statusChangeSchema,
  textSchema,
} from './codecs/index.ts';
import {
  type Condition,
  cancellationReasons,
  type Item,
  type ItemTable,
  isConditionFailed,
  MAX_BATCH_ITEMS,
  MAX_TRANSACT_ITEMS,
  type Page,
  type StartKey,
  type TransactOp,
  tooManyItems,
} from './item-table.ts';
import {
  ACK_DUE_SHARDS,
  indexKeys,
  indexPk,
  keys,
  LEASE_SHARDS,
  prefixes,
  RUN_COUNTER_SHARDS,
} from './keys.ts';

export interface TrackingStoreOptions {
  table: ItemTable;
  clock: Clock;
  retention?: Partial<Retention>;
}

const DEFAULT_PAGE = 100;
const MAX_PAGE = 1000;
/** Attempts to find a free event sequence number when two writers share a timestamp. */
const EVENT_SEQ_ATTEMPTS = 20;

const pageSchema = z
  .object({
    limit: z.number().int().positive().max(MAX_PAGE).optional(),
    cursor: z.string().min(1).optional(),
  })
  .optional();

function conflict(message: string, details: Record<string, unknown> = {}): SpurError {
  return new SpurError('CONFLICT', message, { details });
}

function notFound(what: string, details: Record<string, unknown> = {}): SpurError {
  return new SpurError('NOT_FOUND', `${what} not found`, { details });
}

/** Runs `write`; a failed condition becomes `onConflict()`, any other error is rethrown. */
async function onCondition<T>(write: () => Promise<T>, onConflict: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isConditionFailed(error)) return onConflict();
    throw error;
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The TrackingStore port logic, written once against an ItemTable (WP-010). Every DynamoDB
 * semantic the port relies on (conditional writes, ADD, transactions, sparse indexes) comes from
 * the table, so the memory and DynamoDB adapters behave the same.
 */
export class ItemTableTrackingStore implements TrackingStore {
  readonly #table: ItemTable;
  readonly #clock: Clock;
  readonly #retention: Retention;

  constructor(options: TrackingStoreOptions) {
    this.#table = options.table;
    this.#clock = options.clock;
    this.#retention = parseInput(retentionSchema, options.retention ?? {}, 'retention settings');
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }

  #nowEpoch(): number {
    return Math.floor(this.#clock.now().getTime() / 1000);
  }

  /** An item whose TTL has passed counts as absent: DynamoDB deletes it only eventually. */
  #live(item: Item | null): Item | null {
    if (item === null) return null;
    const ttl = item.ttl;
    if ((typeof ttl === 'number' || typeof ttl === 'bigint') && Number(ttl) <= this.#nowEpoch()) {
      return null;
    }
    return item;
  }

  /** Condition for a first write: no item, or only an expired one. */
  #absent(): Condition {
    return { or: [{ notExists: 'PK' }, { attr: 'ttl', op: '<=', value: this.#nowEpoch() }] };
  }

  async #get(key: { PK: string; SK: string }): Promise<Item | null> {
    return this.#live(await this.#table.get(key));
  }

  #pageRequest(page: KeyPageRequest | undefined): { limit: number; startKey?: StartKey } {
    const p = parseInput(pageSchema, page, 'page request');
    const limit = p?.limit ?? DEFAULT_PAGE;
    if (p?.cursor === undefined) return { limit };
    try {
      const startKey = JSON.parse(Buffer.from(p.cursor, 'base64url').toString('utf8')) as unknown;
      if (typeof startKey !== 'object' || startKey === null || Array.isArray(startKey)) {
        throw new TypeError('cursor is not an object');
      }
      return { limit, startKey: startKey as StartKey };
    } catch (cause) {
      throw new SpurError('CONFIG_INVALID', 'Invalid page cursor', { cause });
    }
  }

  #page<T>(page: Page<Item>, decode: (item: Item) => T): KeyPage<T> {
    const items = page.items.flatMap((i) => (this.#live(i) === null ? [] : [decode(i)]));
    if (page.lastKey === undefined) return { items };
    const cursor = Buffer.from(JSON.stringify(page.lastKey), 'utf8').toString('base64url');
    return { items, cursor };
  }

  async #queryAll(pk: string, skPrefix: string): Promise<Item[]> {
    const out: Item[] = [];
    let startKey: StartKey | undefined;
    do {
      const page = await this.#table.query({
        pk,
        skPrefix,
        limit: MAX_PAGE,
        ...(startKey === undefined ? {} : { startKey }),
      });
      for (const item of page.items) if (this.#live(item) !== null) out.push(item);
      startKey = page.lastKey;
    } while (startKey !== undefined);
    return out;
  }

  // ----- Artifacts and lineage

  async getArtifact(tenantId: string, id: string): Promise<Artifact | null> {
    const item = await this.#get(keys.artifact(tenantId, id));
    return item === null ? null : decodeArtifact(item);
  }

  async createArtifact(tenantId: string, input: NewArtifact): Promise<Artifact> {
    parseInput(idSchema, tenantId, 'tenant id');
    const parsed = parseInput(newArtifactSchema, input, 'artifact') as NewArtifact;
    const artifact = buildArtifact(tenantId, parsed, this.#now());
    const item = encodeArtifact(artifact, this.#retention);
    return onCondition(
      async () => {
        await this.#table.put(item, this.#absent());
        return artifact;
      },
      async () => {
        const existing = await this.getArtifact(tenantId, artifact.id);
        if (existing === null) throw conflict('Artifact changed during create', { id: input.id });
        return existing;
      },
    );
  }

  /** One conditional update (REQ-ENG-003): stage matches and status is queued, or the lease ran out. */
  async takeLease(
    tenantId: string,
    id: string,
    expect: { stage: Artifact['stage'] },
    leaseSeconds: number,
  ): Promise<Artifact | null> {
    const stage = parseInput(stageSchema, expect.stage, 'expected stage');
    parseInput(z.number().int().positive(), leaseSeconds, 'lease seconds');
    const now = this.#clock.now();
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    return onCondition(
      async () =>
        decodeArtifact(
          await this.#table.update(
            keys.artifact(tenantId, id),
            {
              set: {
                status: 'processing',
                leaseUntil,
                updatedAt: nowIso,
                ...indexKeys.gsi3(id, leaseUntil),
              },
              add: { version: 1 },
            },
            {
              and: [
                { exists: 'PK' },
                { attr: 'stage', op: '=', value: stage },
                {
                  or: [
                    { attr: 'status', op: '=', value: 'queued' },
                    {
                      and: [
                        { attr: 'status', op: '=', value: 'processing' },
                        { attr: 'leaseUntil', op: '<', value: nowIso },
                      ],
                    },
                  ],
                },
              ],
            },
          ),
        ),
      async () => null,
    );
  }

  /** Conditional put per child (REQ-ENG-004), then the links in batch writes. */
  async writeChildren(tenantId: string, parentId: string, children: NewArtifact[]): Promise<void> {
    parseInput(idSchema, tenantId, 'tenant id');
    parseInput(idSchema, parentId, 'parent id');
    const parsed = parseInput(z.array(newArtifactSchema), children, 'children') as NewArtifact[];
    const now = this.#now();
    const built = parsed.map((c) => buildArtifact(tenantId, c, now, [parentId]));
    const items = built.map((a) => encodeArtifact(a, this.#retention));
    const links = built.map((a) =>
      encodeChildLink(
        tenantId,
        { parentId, childId: a.id, kind: a.kind, stage: a.stage, status: a.status },
        now,
        this.#retention,
      ),
    );
    await Promise.all(
      items.map((item) =>
        onCondition(
          () => this.#table.put(item, this.#absent()),
          async () => undefined,
        ),
      ),
    );
    for (const batch of chunk(links, MAX_BATCH_ITEMS)) await this.#table.batchWrite(batch);
  }

  async completeStage(tenantId: string, id: string, input: StageResult): Promise<void> {
    const result = parseInput(stageResultSchema, input, 'stage result') as StageResult;
    const current = await this.getArtifact(tenantId, id);
    if (current === null) throw notFound('Artifact', { id });
    if (current.version !== result.expectVersion) {
      throw conflict('Artifact version changed', {
        id,
        expected: result.expectVersion,
        actual: current.version,
      });
    }
    // SPEC-Q-023: `discarded` from `processing` is outside the section 8 table, so it throws.
    assertTransition(current.status, result.status);
    const { leaseUntil: _lease, error: _error, ...rest } = current;
    const next: Artifact = {
      ...rest,
      ...result.fields,
      status: result.status,
      stage: result.stage ?? current.stage,
      ...(result.status === 'error' && result.error !== undefined ? { error: result.error } : {}),
      version: current.version + 1,
      updatedAt: this.#now(),
    };
    await this.#putVersioned(next, current.version);
  }

  async transitionStatus(tenantId: string, id: string, input: StatusChange): Promise<Artifact> {
    const change = parseInput(statusChangeSchema, input, 'status change') as StatusChange;
    assertTransition(change.from, change.to);
    const current = await this.getArtifact(tenantId, id);
    if (current === null) throw notFound('Artifact', { id });
    if (current.status !== change.from) {
      throw conflict('Artifact status changed', {
        id,
        expected: change.from,
        actual: current.status,
      });
    }
    if (change.expectVersion !== undefined && change.expectVersion !== current.version) {
      throw conflict('Artifact version changed', {
        id,
        expected: change.expectVersion,
        actual: current.version,
      });
    }
    const { leaseUntil, error, ...rest } = current;
    const next: Artifact = {
      ...rest,
      // A lease belongs to `processing`; a retry back to `queued` clears the old error.
      ...(change.to === 'processing' && leaseUntil !== undefined ? { leaseUntil } : {}),
      ...(change.to !== 'queued' && error !== undefined ? { error } : {}),
      status: change.to,
      stage: change.stage ?? current.stage,
      version: current.version + 1,
      updatedAt: this.#now(),
    };
    await this.#putVersioned(next, current.version);
    return next;
  }

  /** Replaces an artifact with a condition on its version (REQ-ENG-005). */
  async #putVersioned(next: Artifact, expectVersion: number): Promise<void> {
    await onCondition(
      () =>
        this.#table.put(encodeArtifact(next, this.#retention), {
          attr: 'version',
          op: '=',
          value: expectVersion,
        }),
      async () => {
        throw conflict('Artifact version changed', { id: next.id, expected: expectVersion });
      },
    );
  }

  async listChildren(
    tenantId: string,
    parentId: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<ChildLink>> {
    const result = await this.#table.query({
      pk: keys.artifact(tenantId, parentId).PK,
      skPrefix: prefixes.childLinks,
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeChildLink);
  }

  async appendEvents(
    tenantId: string,
    artifactId: string,
    events: NewArtifactEvent[],
  ): Promise<void> {
    parseInput(idSchema, artifactId, 'artifact id');
    const parsed = parseInput(z.array(newEventSchema), events, 'events') as NewArtifactEvent[];
    await Promise.all(
      parsed.map(async (event, index) => {
        // Sequence numbers are the index in the call; a writer sharing the timestamp moves on.
        for (let attempt = 0; attempt < EVENT_SEQ_ATTEMPTS; attempt++) {
          const seq = index + attempt * parsed.length;
          const item = encodeEvent(tenantId, { ...event, artifactId, seq }, this.#retention);
          const written = await onCondition(
            async () => {
              await this.#table.put(item, { notExists: 'PK' });
              return true;
            },
            async () => false,
          );
          if (written) return;
        }
        throw conflict('No free event sequence number', { artifactId, at: event.at });
      }),
    );
  }

  async listEvents(
    tenantId: string,
    artifactId: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<ArtifactEvent>> {
    const result = await this.#table.query({
      pk: keys.artifact(tenantId, artifactId).PK,
      skPrefix: prefixes.events,
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeEvent);
  }

  // ----- Runs

  async createRun(tenantId: string, input: NewRun): Promise<Run> {
    parseInput(idSchema, tenantId, 'tenant id');
    const parsed = parseInput(newRunSchema, input, 'run') as NewRun;
    const run: Run = { ...parsed, tenantId, status: 'running' };
    return onCondition(
      async () => {
        await this.#table.put(encodeRun(run, this.#retention), this.#absent());
        return run;
      },
      async () => {
        const existing = await this.getRun(tenantId, run.id);
        if (existing === null) throw conflict('Run changed during create', { id: run.id });
        return existing;
      },
    );
  }

  async getRun(tenantId: string, runId: string): Promise<Run | null> {
    const item = await this.#get(keys.run(tenantId, runId));
    return item === null ? null : decodeRun(item);
  }

  async addRunCounts(
    tenantId: string,
    runId: string,
    shard: RunCounterShard,
    delta: Partial<RunCounts>,
  ): Promise<void> {
    const d = parseInput(runCountsDeltaSchema, delta, 'run count delta');
    const add: Record<string, number> = {};
    for (const name of ['pending', 'ok', 'error'] as const) {
      const value = d[name];
      if (value !== undefined && value !== 0) add[name] = value;
    }
    const key = keys.runCounterShard(tenantId, runId, shard);
    if (Object.keys(add).length === 0) return;
    await this.#table.update(key, {
      set: {
        type: 'runCounterShard',
        tenantId,
        runId,
        shard,
        ttl: Math.floor(this.#clock.now().getTime() / 1000) + this.#retention.metadataDays * 86_400,
      },
      add,
    });
  }

  /** Sums the 16 shards (REQ-TRK-003). */
  async getRunCounts(tenantId: string, runId: string): Promise<RunCounts> {
    const shards = await this.#queryAll(keys.run(tenantId, runId).PK, prefixes.runCounterShards);
    const total: RunCounts = { pending: 0, ok: 0, error: 0 };
    for (const item of shards.slice(0, RUN_COUNTER_SHARDS)) {
      const counts = decodeRunCounts(item);
      total.pending += counts.pending;
      total.ok += counts.ok;
      total.error += counts.error;
    }
    return total;
  }

  async completeRun(
    tenantId: string,
    runId: string,
    input: { status: 'ok' | 'error'; endedAt: string },
  ): Promise<Run> {
    const result = parseInput(
      z.object({ status: z.enum(['ok', 'error']), endedAt: isoSchema }),
      input,
      'run result',
    );
    const current = await this.getRun(tenantId, runId);
    if (current === null) throw notFound('Run', { runId });
    if (current.status === result.status && current.endedAt === result.endedAt) return current;
    if (current.status !== 'running') throw conflict('Run already completed', { runId });
    const next: Run = { ...current, ...result };
    await onCondition(
      () =>
        this.#table.put(encodeRun(next, this.#retention), {
          attr: 'status',
          op: '=',
          value: 'running',
        }),
      async () => {
        throw conflict('Run already completed', { runId });
      },
    );
    return next;
  }

  // ----- Merge batches

  async openMergeBatch(
    tenantId: string,
    mergeKey: string,
    init: { batchId: string; flushAt?: string },
  ): Promise<MergeBatch> {
    parseInput(textSchema, mergeKey, 'merge key');
    const parsed = parseInput(mergeBatchInitSchema, init, 'merge batch');
    const batches = await this.#queryAll(
      keys.mergeBatch(tenantId, mergeKey, parsed.batchId).PK,
      prefixes.mergeBatches,
    );
    const open = batches.map(decodeMergeBatch).find((b) => b.status === 'open');
    if (open !== undefined) return open;
    const batch: MergeBatch = {
      mergeKey,
      batchId: parsed.batchId,
      status: 'open',
      memberCount: 0,
      ...(parsed.flushAt === undefined ? {} : { flushAt: parsed.flushAt }),
    };
    return onCondition(
      async () => {
        await this.#table.put(
          encodeMergeBatch(tenantId, batch, this.#now(), this.#retention),
          this.#absent(),
        );
        return batch;
      },
      async () => {
        const existing = await this.getMergeBatch(tenantId, mergeKey, parsed.batchId);
        if (existing?.status !== 'open') {
          throw conflict('Merge batch exists and is not open', { batchId: parsed.batchId });
        }
        return existing;
      },
    );
  }

  async getMergeBatch(
    tenantId: string,
    mergeKey: string,
    batchId: string,
  ): Promise<MergeBatch | null> {
    const item = await this.#get(keys.mergeBatch(tenantId, mergeKey, batchId));
    return item === null ? null : decodeMergeBatch(item);
  }

  /** Member put and count increment in one transaction; a repeated member is a no-op. */
  async addMergeMember(tenantId: string, input: MergeMember): Promise<void> {
    const member = parseInput(mergeMemberSchema, input, 'merge member') as MergeMember;
    try {
      await this.#table.transact([
        {
          put: encodeMergeMember(tenantId, member, this.#now(), this.#retention),
          condition: { notExists: 'PK' },
        },
        {
          update: keys.mergeBatch(tenantId, member.mergeKey, member.batchId),
          changes: { add: { memberCount: 1 } },
          condition: { attr: 'status', op: '=', value: 'open' },
        },
      ]);
    } catch (error) {
      const reasons = cancellationReasons(error);
      if (reasons?.[0] === 'ConditionalCheckFailed') return;
      if (reasons !== undefined) {
        throw conflict('Merge batch is not open', { batchId: member.batchId });
      }
      throw error;
    }
  }

  async listMergeMembers(
    tenantId: string,
    mergeKey: string,
    batchId: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<MergeMember>> {
    const result = await this.#table.query({
      pk: keys.mergeBatch(tenantId, mergeKey, batchId).PK,
      skPrefix: prefixes.mergeMembers(batchId),
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeMergeMember);
  }

  async closeMergeBatch(
    tenantId: string,
    mergeKey: string,
    batchId: string,
    to: 'flushing' | 'flushed',
  ): Promise<MergeBatch> {
    const target = parseInput(z.enum(['flushing', 'flushed']), to, 'merge batch status');
    const from = target === 'flushing' ? 'open' : 'flushing';
    return onCondition(
      async () =>
        decodeMergeBatch(
          await this.#table.update(
            keys.mergeBatch(tenantId, mergeKey, batchId),
            { set: { status: target } },
            { attr: 'status', op: '=', value: from },
          ),
        ),
      async () => {
        throw conflict(`Merge batch is not ${from}`, { batchId, to: target });
      },
    );
  }

  // ----- Counters (REQ-CNT-001, REQ-SCR-007)

  async allocateCounter(
    tenantId: string,
    key: string,
    owner: { artifactId: string; callIndex: number },
  ): Promise<bigint> {
    parseInput(counterKeySchema, key, 'counter key');
    const o = parseInput(
      z.object({ artifactId: idSchema, callIndex: z.number().int().nonnegative() }),
      owner,
      'counter owner',
    );
    const allocationKey = keys.counterAllocation(tenantId, o.artifactId, key, o.callIndex);
    const existing = await this.#get(allocationKey);
    if (existing !== null) return decodeCounterAllocation(existing).value;
    const counter = await this.#table.update(keys.counter(tenantId, key), {
      set: counterIdentity(tenantId, key),
      add: { value: 1 },
    });
    const value = decodeCounter(counter).value;
    const allocation: CounterAllocation = { ...o, key, value };
    return onCondition(
      async () => {
        await this.#table.put(
          encodeCounterAllocation(tenantId, allocation, this.#now(), this.#retention),
          this.#absent(),
        );
        return value;
      },
      // A concurrent call with the same owner won; its value stands.
      async () => {
        const winner = await this.#get(allocationKey);
        if (winner === null) throw conflict('Counter allocation changed', { key });
        return decodeCounterAllocation(winner).value;
      },
    );
  }

  async getCounter(tenantId: string, key: string): Promise<bigint | null> {
    const item = await this.#get(keys.counter(tenantId, key));
    return item === null ? null : decodeCounter(item).value;
  }

  async listCounters(
    tenantId: string,
    prefix: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<CounterValue>> {
    parseInput(z.string(), prefix, 'counter prefix');
    // SPEC-Q-024: no index serves a prefix list of counter partitions; this scans.
    const result = await this.#table.scanPrefix({
      pkPrefix: prefixes.counterPartitions(tenantId, prefix),
      sk: keys.counter(tenantId, 'x').SK,
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeCounter);
  }

  async resetCounter(tenantId: string, key: string, value: bigint): Promise<void> {
    parseInput(counterKeySchema, key, 'counter key');
    parseInput(z.bigint().nonnegative(), value, 'counter value');
    await this.#table.put(encodeCounter(tenantId, key, value));
  }

  async listCounterAllocations(tenantId: string, artifactId: string): Promise<CounterAllocation[]> {
    const items = await this.#queryAll(
      keys.artifact(tenantId, artifactId).PK,
      prefixes.counterAllocations,
    );
    return items.map(decodeCounterAllocation);
  }

  // ----- Inbound seen (REQ-CH-003) and control numbers (REQ-ENV-004)

  async recordInboundSeen(tenantId: string, input: NewInboundSeen): Promise<FirstWrite> {
    parseInput(idSchema, tenantId, 'tenant id');
    const entry = parseInput(newInboundSeenSchema, input, 'inbound seen entry');
    return onCondition<FirstWrite>(
      async () => {
        await this.#table.put(encodeInboundSeen(tenantId, entry), this.#absent());
        return { artifactId: entry.artifactId, duplicate: false };
      },
      async () => {
        const first = await this.getInboundSeen(tenantId, entry);
        if (first === null) throw conflict('Inbound seen entry changed', {});
        return { artifactId: first.firstArtifactId, duplicate: true };
      },
    );
  }

  async getInboundSeen(
    tenantId: string,
    key: Pick<InboundSeen, 'channelId' | 'sha256' | 'filename'>,
  ): Promise<InboundSeen | null> {
    const item = await this.#get(
      keys.inboundSeen(tenantId, key.channelId, key.sha256, key.filename),
    );
    return item === null ? null : decodeInboundSeen(item);
  }

  async recordControlNumber(tenantId: string, input: ControlNumber): Promise<FirstWrite> {
    parseInput(idSchema, tenantId, 'tenant id');
    const entry = parseInput(controlNumberSchema, input, 'control number');
    return onCondition<FirstWrite>(
      async () => {
        await this.#table.put(
          encodeControlNumber(tenantId, entry, this.#now(), this.#retention),
          this.#absent(),
        );
        return { artifactId: entry.artifactId, duplicate: false };
      },
      async () => {
        const first = await this.getControlNumber(tenantId, entry);
        if (first === null) throw conflict('Control number changed', {});
        return { artifactId: first.artifactId, duplicate: true };
      },
    );
  }

  async getControlNumber(tenantId: string, key: ControlNumberKey): Promise<ControlNumber | null> {
    const k = parseInput(controlNumberKeySchema, key, 'control number key');
    const item = await this.#get(keys.controlNumber(tenantId, k));
    return item === null ? null : decodeControlNumber(item);
  }

  // ----- Index queries

  async findByControlRef(
    tenantId: string,
    partnerId: string,
    controlRef: string,
  ): Promise<Artifact[]> {
    const pk = indexPk.gsi1(tenantId, partnerId, controlRef);
    const out: Artifact[] = [];
    let startKey: StartKey | undefined;
    do {
      const page = await this.#table.queryIndex({
        index: 'GSI1',
        pk,
        limit: MAX_PAGE,
        ...(startKey === undefined ? {} : { startKey }),
      });
      for (const item of page.items) {
        // The partition key already scopes to the tenant; the check guards foreign items.
        if (this.#live(item) !== null && item.tenantId === tenantId) out.push(decodeArtifact(item));
      }
      startKey = page.lastKey;
    } while (startKey !== undefined);
    return out;
  }

  async listAckDue(
    bucket: string,
    shard: AckDueShard,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>> {
    parseInput(
      z
        .number()
        .int()
        .min(0)
        .max(ACK_DUE_SHARDS - 1),
      shard,
      'ack-due shard',
    );
    const result = await this.#table.queryIndex({
      index: 'GSI2',
      pk: indexPk.gsi2(bucket, shard),
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeArtifact);
  }

  async listExpiredLeases(
    shard: RunCounterShard,
    before: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>> {
    parseInput(
      z
        .number()
        .int()
        .min(0)
        .max(LEASE_SHARDS - 1),
      shard,
      'lease shard',
    );
    const skBelow = parseInput(isoSchema, before, 'lease cut-off');
    const result = await this.#table.queryIndex({
      index: 'GSI3',
      pk: indexPk.gsi3(shard),
      skBelow,
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeArtifact);
  }

  // ----- State entries (REQ-ST-001)

  async getState(tenantId: string, namespace: string, key: string): Promise<StateEntry | null> {
    const item = await this.#get(keys.stateEntry(tenantId, namespace, key));
    return item === null ? null : decodeStateEntry(item);
  }

  async putState(
    tenantId: string,
    input: { namespace: string; key: string; value: unknown; ttlSeconds?: number },
    expectVersion: number | null,
  ): Promise<StateEntry> {
    const entry = parseInput(stateInputSchema, input, 'state entry');
    const expected = parseInput(
      z.number().int().positive().nullable(),
      expectVersion,
      'expected version',
    );
    const item = encodeStateEntry(tenantId, entry, (expected ?? 0) + 1, this.#now());
    await onCondition(
      () => this.#table.put(item, this.#stateCondition(expected)),
      async () => {
        throw conflict('State entry version changed', { namespace: entry.namespace });
      },
    );
    return decodeStateEntry(item);
  }

  async deleteState(
    tenantId: string,
    namespace: string,
    key: string,
    expectVersion?: number,
  ): Promise<void> {
    parseInput(z.number().int().positive().optional(), expectVersion, 'expected version');
    await onCondition(
      () =>
        this.#table.delete(
          keys.stateEntry(tenantId, namespace, key),
          expectVersion === undefined ? undefined : this.#stateCondition(expectVersion),
        ),
      async () => {
        throw conflict('State entry version changed', { namespace });
      },
    );
  }

  #stateCondition(expectVersion: number | null): Condition {
    return expectVersion === null
      ? this.#absent()
      : { attr: 'version', op: '=', value: expectVersion };
  }

  // ----- Side-effect commit (REQ-ENG-005, REQ-SCR-006, REQ-SCR-007)

  async commitSideEffects(tenantId: string, artifactId: string, input: SideEffects): Promise<void> {
    parseInput(idSchema, tenantId, 'tenant id');
    parseInput(idSchema, artifactId, 'artifact id');
    const effects = parseInput(sideEffectsSchema, input, 'side effects') as SideEffects;
    const now = this.#now();

    // A retried document repeats its calls: allocations already made with the same value stand.
    const made = new Map<string, bigint>();
    if (effects.counters.length > 0) {
      for (const a of await this.listCounterAllocations(tenantId, artifactId)) {
        made.set(`${a.key}\u0000${a.callIndex}`, a.value);
      }
    }
    const byKey = new Map<string, { callIndex: number; value: bigint }[]>();
    for (const call of effects.counters) {
      const id = `${call.key}\u0000${call.callIndex}`;
      const prior = made.get(id);
      if (prior !== undefined) {
        if (prior !== call.value) {
          throw conflict('Counter allocation differs from the first commit', { key: call.key });
        }
        continue;
      }
      made.set(id, call.value);
      byKey.set(call.key, [...(byKey.get(call.key) ?? []), call]);
    }

    const ops: TransactOp[] = [];
    for (const [key, calls] of byKey) {
      const sorted = [...calls].sort((a, b) => a.callIndex - b.callIndex);
      const first = (sorted[0] as { value: bigint }).value;
      sorted.forEach((call, i) => {
        if (call.value !== first + BigInt(i)) {
          throw new SpurError('CONFIG_INVALID', 'Counter calls must take consecutive values', {
            details: { key },
          });
        }
      });
      const last = first + BigInt(sorted.length - 1);
      ops.push({
        update: keys.counter(tenantId, key),
        changes: { set: { ...counterIdentity(tenantId, key), value: last } },
        // The counter must still hold the value the script read (CONFLICT if it moved).
        condition:
          first === 1n
            ? { or: [{ notExists: 'PK' }, { attr: 'value', op: '=', value: 0n }] }
            : { attr: 'value', op: '=', value: first - 1n },
      });
      for (const call of sorted) {
        ops.push({
          put: encodeCounterAllocation(
            tenantId,
            { artifactId, key, callIndex: call.callIndex, value: call.value },
            now,
            this.#retention,
          ),
          condition: this.#absent(),
        });
      }
    }
    const seen = new Set<string>();
    for (const write of effects.state) {
      const id = `${write.namespace}\u0000${write.key}`;
      if (seen.has(id)) {
        throw new SpurError('CONFIG_INVALID', 'A commit writes each state key at most once', {
          details: { namespace: write.namespace },
        });
      }
      seen.add(id);
      if (write.op === 'set') {
        const entry = {
          namespace: write.namespace,
          key: write.key,
          value: write.value,
          ...(write.ttlSeconds === undefined ? {} : { ttlSeconds: write.ttlSeconds }),
        };
        ops.push({
          put: encodeStateEntry(tenantId, entry, (write.expectVersion ?? 0) + 1, now),
          condition: this.#stateCondition(write.expectVersion),
        });
      } else {
        ops.push({
          delete: keys.stateEntry(tenantId, write.namespace, write.key),
          condition: this.#stateCondition(write.expectVersion),
        });
      }
    }
    if (ops.length > MAX_TRANSACT_ITEMS) {
      throw tooManyItems('side-effect commit', ops.length, MAX_TRANSACT_ITEMS);
    }
    if (ops.length === 0) return;
    try {
      await this.#table.transact(ops);
    } catch (error) {
      const reasons = cancellationReasons(error);
      if (reasons === undefined) throw error;
      throw new SpurError('CONFLICT', 'Side effects conflict with a concurrent change', {
        details: { artifactId, cancellationReasons: reasons },
        cause: error,
      });
    }
  }

  // ----- Config pointer (REQ-ARC-006)

  async getConfigPointer(tenantId: string): Promise<ConfigPointer | null> {
    const item = await this.#get(keys.configPointer(tenantId));
    return item === null ? null : decodeConfigPointer(item);
  }

  async setConfigPointer(
    tenantId: string,
    input: ConfigPointer,
    expectPrevious: number | null,
  ): Promise<void> {
    const pointer = parseInput(configPointerSchema, input, 'config pointer');
    const previous = parseInput(
      z.number().int().positive().nullable(),
      expectPrevious,
      'expected previous version',
    );
    await onCondition(
      () =>
        this.#table.put(
          encodeConfigPointer(tenantId, pointer),
          previous === null ? { notExists: 'PK' } : { attr: 'version', op: '=', value: previous },
        ),
      async () => {
        throw conflict('Config pointer version changed', { expected: previous });
      },
    );
  }
}

const stateWriteSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('set'),
    namespace: textSchema,
    key: textSchema,
    value: z.unknown(),
    ttlSeconds: z.number().int().positive().optional(),
    expectVersion: z.number().int().positive().nullable(),
  }),
  z.object({
    op: z.literal('delete'),
    namespace: textSchema,
    key: textSchema,
    expectVersion: z.number().int().positive().nullable(),
  }),
]);

const sideEffectsSchema = z.object({
  counters: z.array(
    z.object({
      key: textSchema,
      callIndex: z.number().int().nonnegative(),
      value: z.bigint().positive(),
    }),
  ),
  state: z.array(stateWriteSchema),
});

/** The TrackingStore over `table`; adapters call this with their own ItemTable. */
export function createTrackingStore(options: TrackingStoreOptions): TrackingStore {
  return new ItemTableTrackingStore(options);
}
