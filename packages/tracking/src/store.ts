import {
  type AckState,
  assertTransition,
  runTriggerSchema,
  SpurError,
  stageSchema,
} from '@spur/domain';
import type {
  AckDueShard,
  AckStateChange,
  Artifact,
  ArtifactEvent,
  ChildGroup,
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
  RunListFilter,
  SideEffects,
  StageResult,
  StateEntry,
  StateIncrement,
  StatusChange,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';
import {
  ackStateChangeSchema,
  buildArtifact,
  childGroupsSchema,
  configPointerSchema,
  controlNumberKeySchema,
  controlNumberSchema,
  counterIdentity,
  counterKeySchema,
  counterRangeCountSchema,
  decodeArtifact,
  decodeChildLink,
  decodeConfigPointer,
  decodeControlNumber,
  decodeCounter,
  decodeCounterAllocation,
  decodeCounterRange,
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
  isCounted,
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
  runCounterIdentity,
  runCountsDeltaSchema,
  stageResultSchema,
  stateIncrementSchema,
  stateInputSchema,
  statusChangeSchema,
  textSchema,
  ttlAfterSeconds,
} from './codecs/index.ts';
import { retryConflicts } from './conflicts.ts';
import {
  type Condition,
  cancellationReasons,
  conditionFailed,
  type Item,
  type ItemTable,
  isConditionFailed,
  MAX_BATCH_ITEMS,
  MAX_TRANSACT_ITEMS,
  type Page,
  type StartKey,
  type TransactOp,
  tooManyItems,
  type Update,
} from './item-table.ts';
import {
  ACK_DUE_SHARDS,
  type ItemKey,
  indexKeys,
  indexPk,
  keys,
  LEASE_SHARDS,
  prefixes,
  QUEUED_SHARDS,
  RUN_COUNTER_SHARDS,
  stableHash,
} from './keys.ts';
import {
  type CountedChild,
  type CountsDelta,
  childBatches,
  createdDelta,
  isEmptyDelta,
  movedDelta,
  sumByRun,
} from './run-counts.ts';

function encodeCursor(key: StartKey): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

export interface TrackingStoreOptions {
  table: ItemTable;
  clock: Clock;
  retention?: Partial<Retention>;
}

const DEFAULT_PAGE = 100;
const MAX_PAGE = 1000;
/** Attempts to find a free event sequence number when two writers share a timestamp. */
const EVENT_SEQ_ATTEMPTS = 20;

/** Index pages `listRuns` reads per call before it returns what it found (CR-033). */
const MAX_RUN_LIST_READS = 10;

const runListFilterSchema = z.strictObject({
  trigger: z.array(runTriggerSchema).optional(),
  status: z.array(z.enum(['running', 'ok', 'error'])).optional(),
  routeId: textSchema.optional(),
  from: isoSchema.optional(),
  to: isoSchema.optional(),
});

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

const ACK_RESULTS: readonly AckState[] = ['accepted', 'partial', 'rejected'];

/** The CR-034 move table: any state to a result, and `expected` to `overdue`. */
function isAckMove(from: readonly AckState[], to: AckState): boolean {
  if (ACK_RESULTS.includes(to)) return true;
  return to === 'overdue' && from.every((state) => state === 'expected');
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

  // A plain write can meet a transaction on its item, so every one goes through the retry.

  #put(item: Item, condition?: Condition): Promise<void> {
    return retryConflicts(() => this.#table.put(item, condition));
  }

  #update(key: ItemKey, changes: Update, condition?: Condition): Promise<Item> {
    return retryConflicts(() => this.#table.update(key, changes, condition));
  }

  #delete(key: ItemKey, condition?: Condition): Promise<void> {
    return retryConflicts(() => this.#table.delete(key, condition));
  }

  // ----- Run counts in the transaction of the write they describe (REQ-TRK-003, CR-031)

  /** One shard update; `shard` may be any non-negative number. */
  #countOp(tenantId: string, runId: string, shard: number, delta: CountsDelta): TransactOp {
    const n = shard % RUN_COUNTER_SHARDS;
    return {
      update: keys.runCounterShard(tenantId, runId, n),
      changes: {
        set: runCounterIdentity(tenantId, runId, n, this.#now(), this.#retention),
        add: { ...delta },
      },
    };
  }

  /**
   * Puts an artifact and applies its count, both or neither. Throws `conditionFailed()` like a
   * plain put. A conflict moves the count to the next shard: only the sum has meaning.
   */
  async #putCounted(
    artifact: Artifact,
    counted: boolean,
    delta: CountsDelta,
    condition: Condition,
  ): Promise<void> {
    const item = encodeArtifact(artifact, this.#retention, counted);
    if (!counted || isEmptyDelta(delta)) return this.#put(item, condition);
    const { tenantId, id, runId } = artifact;
    const shard = stableHash(id);
    try {
      await retryConflicts((n) =>
        this.#table.transact([
          { put: item, condition },
          this.#countOp(tenantId, runId, shard + n, delta),
        ]),
      );
    } catch (error) {
      if (cancellationReasons(error) !== undefined) throw conditionFailed();
      throw error;
    }
  }

  /**
   * Creates the children of one batch that do not exist yet. One existing child cancels the
   * transaction; it was counted by the one that created it, so it is dropped with its count.
   */
  async #createChildren(tenantId: string, batch: CountedChild[], shard: number): Promise<void> {
    const condition = this.#absent();
    let children = batch;
    while (children.length > 0) {
      const puts = children.map(({ item }): TransactOp => ({ put: item, condition }));
      const sums = [...sumByRun(children)];
      try {
        await retryConflicts((n) =>
          this.#table.transact([
            ...puts,
            ...sums.map(([runId, delta]) => this.#countOp(tenantId, runId, shard + n, delta)),
          ]),
        );
        return;
      } catch (error) {
        const reasons = cancellationReasons(error);
        const absent = children.filter((_, i) => reasons?.[i] !== 'ConditionalCheckFailed');
        if (absent.length === children.length) throw error;
        children = absent;
      }
    }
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
    return { items, cursor: encodeCursor(page.lastKey) };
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
    return onCondition(
      async () => {
        await this.#putCounted(
          artifact,
          parsed.counted !== false,
          createdDelta(artifact.status),
          this.#absent(),
        );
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
    expect: { stage: Artifact['stage']; countAttempt?: boolean },
    leaseSeconds: number,
  ): Promise<Artifact | null> {
    const stage = parseInput(stageSchema, expect.stage, 'expected stage');
    const countAttempt = parseInput(z.boolean().optional(), expect.countAttempt, 'count attempt');
    parseInput(z.number().int().positive(), leaseSeconds, 'lease seconds');
    const now = this.#clock.now();
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    return onCondition(
      async () =>
        decodeArtifact(
          await this.#update(
            keys.artifact(tenantId, id),
            {
              set: {
                status: 'processing',
                leaseUntil,
                updatedAt: nowIso,
                ...indexKeys.gsi3(id, leaseUntil),
              },
              // CR-048: the attempt is counted in the same conditional update as the take.
              add: countAttempt === true ? { version: 1, attempt: 1 } : { version: 1 },
              // A leased item is no longer `queued` (CR-035).
              remove: ['GSI5PK', 'GSI5SK'],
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

  async writeChildren(tenantId: string, parentId: string, children: NewArtifact[]): Promise<void> {
    await this.writeChildGroups(tenantId, [{ parentId, children }]);
  }

  /** Counted transactions of conditional puts (REQ-ENG-004), then the links in batch writes. */
  async writeChildGroups(tenantId: string, input: ChildGroup[]): Promise<void> {
    parseInput(idSchema, tenantId, 'tenant id');
    const groups = parseInput(childGroupsSchema, input, 'children') as ChildGroup[];
    const now = this.#now();
    // DynamoDB rejects a transaction or batch that names an item twice: the first one stands.
    const children = new Map<string, CountedChild>();
    const links = new Map<string, Item>();
    for (const { parentId, children: group } of groups) {
      for (const child of group) {
        const a = buildArtifact(tenantId, child, now, [parentId]);
        const counted = child.counted !== false;
        if (!children.has(a.id)) {
          children.set(a.id, {
            parentId,
            runId: a.runId,
            item: encodeArtifact(a, this.#retention, counted),
            delta: counted ? createdDelta(a.status) : {},
          });
        }
        const link = { parentId, childId: a.id, kind: a.kind, stage: a.stage, status: a.status };
        const linkId = `${parentId}/${a.id}`;
        if (!links.has(linkId)) {
          links.set(linkId, encodeChildLink(tenantId, link, now, this.#retention));
        }
      }
    }
    // One batch after another: a crash never leaves a child without the ones listed before it.
    for (const [i, batch] of childBatches([...children.values()]).entries()) {
      const { parentId } = batch[0] as CountedChild;
      await this.#createChildren(tenantId, batch, stableHash(parentId) + i);
    }
    for (const batch of chunk([...links.values()], MAX_BATCH_ITEMS)) {
      await this.#table.batchWrite(batch);
    }
  }

  async completeStage(tenantId: string, id: string, input: StageResult): Promise<void> {
    const result = parseInput(stageResultSchema, input, 'stage result') as StageResult;
    const item = await this.#get(keys.artifact(tenantId, id));
    if (item === null) throw notFound('Artifact', { id });
    const current = decodeArtifact(item);
    if (current.version !== result.expectVersion) {
      throw conflict('Artifact version changed', {
        id,
        expected: result.expectVersion,
        actual: current.version,
      });
    }
    assertTransition(current.status, result.status);
    const { leaseUntil: _lease, error: _error, ...rest } = current;
    const stage = result.stage ?? current.stage;
    const next: Artifact = {
      ...rest,
      ...result.fields,
      status: result.status,
      stage,
      // CR-048: attempts count per stage.
      attempt: stage === current.stage ? current.attempt : 0,
      ...(result.status === 'error' && result.error !== undefined ? { error: result.error } : {}),
      version: current.version + 1,
      updatedAt: this.#now(),
    };
    await this.#putVersioned(next, current, isCounted(item));
  }

  async transitionStatus(tenantId: string, id: string, input: StatusChange): Promise<Artifact> {
    const change = parseInput(statusChangeSchema, input, 'status change') as StatusChange;
    assertTransition(change.from, change.to);
    const isRetry = change.from === 'error' && change.to === 'queued';
    if (isRetry !== (change.runId !== undefined)) {
      throw new SpurError(
        'CONFIG_INVALID',
        isRetry ? 'A retry needs the run it belongs to' : 'Only a retry moves to another run',
        { details: { id, from: change.from, to: change.to } },
      );
    }
    const item = await this.#get(keys.artifact(tenantId, id));
    if (item === null) throw notFound('Artifact', { id });
    const current = decodeArtifact(item);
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
    if (change.runId === current.runId) {
      throw new SpurError('CONFIG_INVALID', 'A retry must move to another run', {
        details: { id, runId: current.runId },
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
      runId: change.runId ?? current.runId,
      // CR-048: an operator retry starts counting again.
      attempt: isRetry ? 0 : current.attempt,
      version: current.version + 1,
      updatedAt: this.#now(),
    };
    // An uncounted artifact joins the counts of the run its retry moves it to.
    await this.#putVersioned(next, current, isRetry || isCounted(item));
    return next;
  }

  async updateAckState(tenantId: string, id: string, input: AckStateChange): Promise<Artifact> {
    const change = parseInput(ackStateChangeSchema, input, 'acknowledgement-state change');
    const illegal = (from: readonly AckState[]): SpurError =>
      new SpurError('ILLEGAL_TRANSITION', `Acknowledgement state cannot move to ${change.to}`, {
        details: { id, from, to: change.to },
      });
    if (!isAckMove(change.from, change.to)) throw illegal(change.from);
    const item = await this.#get(keys.artifact(tenantId, id));
    if (item === null) throw notFound('Artifact', { id });
    const current = decodeArtifact(item);
    if (!change.from.includes(current.ackState)) {
      throw conflict('Acknowledgement state changed', {
        id,
        expected: change.from,
        actual: current.ackState,
      });
    }
    if (change.expectVersion !== undefined && change.expectVersion !== current.version) {
      throw conflict('Artifact version changed', {
        id,
        expected: change.expectVersion,
        actual: current.version,
      });
    }
    const { error, ...rest } = current;
    // A rejection sets its error; a move away from `rejected` drops only the error it set.
    const kept =
      error !== undefined && !(error.code === 'ACK_REJECTED' && change.to !== 'rejected');
    const nextError = change.error ?? (kept ? error : undefined);
    const next: Artifact = {
      ...rest,
      ...(nextError === undefined ? {} : { error: nextError }),
      ackState: change.to,
      version: current.version + 1,
      updatedAt: this.#now(),
    };
    await this.#putVersioned(next, current, isCounted(item));
    return next;
  }

  /** Replaces an artifact, with its count, on the condition of its version (REQ-ENG-005). */
  async #putVersioned(next: Artifact, current: Artifact, counted: boolean): Promise<void> {
    const { version } = current;
    await onCondition(
      () =>
        this.#putCounted(next, counted, movedDelta(current.status, next.status), {
          attr: 'version',
          op: '=',
          value: version,
        }),
      async () => {
        throw conflict('Artifact version changed', { id: next.id, expected: version });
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
              await this.#put(item, { notExists: 'PK' });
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
    const { open, ...rest } = parsed;
    const run: Run = {
      ...rest,
      ...(open === true ? { open } : {}),
      tenantId,
      status: 'running',
    };
    return onCondition(
      async () => {
        await this.#put(encodeRun(run, this.#retention), this.#absent());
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

  async listRuns(
    tenantId: string,
    filter: RunListFilter,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Run>> {
    parseInput(idSchema, tenantId, 'tenant id');
    const f = parseInput(runListFilterSchema, filter, 'run filter');
    const { limit, startKey } = this.#pageRequest(page);
    if (f.from !== undefined && f.to !== undefined && f.from >= f.to) return { items: [] };
    const matches = (run: Run) =>
      (f.trigger === undefined || f.trigger.includes(run.trigger)) &&
      (f.status === undefined || f.status.includes(run.status)) &&
      (f.routeId === undefined || run.routeId === f.routeId);
    const runs: Run[] = [];
    let start = startKey;
    // Trigger, status and route filter the time-window key range; reads are bounded, so a sparse
    // match returns a short page with a cursor rather than reading the whole partition.
    for (let read = 0; read < MAX_RUN_LIST_READS; read++) {
      const result = await this.#table.queryIndex({
        index: 'GSI4',
        pk: indexPk.gsi4(tenantId),
        ...(f.from === undefined ? {} : { skAtLeast: f.from }),
        ...(f.to === undefined ? {} : { skBelow: f.to }),
        descending: true,
        limit,
        ...(start === undefined ? {} : { startKey: start }),
      });
      for (const item of result.items) {
        if (this.#live(item) === null) continue;
        const run = decodeRun(item);
        if (!matches(run)) continue;
        runs.push(run);
        if (runs.length === limit) {
          const at = { PK: item.PK, SK: item.SK, GSI4PK: item.GSI4PK, GSI4SK: item.GSI4SK } as Item;
          return { items: runs, cursor: encodeCursor(at) };
        }
      }
      if (result.lastKey === undefined) return { items: runs };
      start = result.lastKey;
    }
    return { items: runs, cursor: encodeCursor(start as StartKey) };
  }

  async sealRun(tenantId: string, runId: string): Promise<void> {
    await onCondition(
      async () => {
        await this.#update(keys.run(tenantId, runId), { remove: ['open'] }, { exists: 'PK' });
      },
      async () => {
        throw notFound('Run', { runId });
      },
    );
  }

  async addRunCounts(
    tenantId: string,
    runId: string,
    shard: RunCounterShard,
    delta: Partial<Pick<RunCounts, 'ok' | 'error'>>,
  ): Promise<void> {
    const d = parseInput(runCountsDeltaSchema, delta, 'run count delta');
    const add: Record<string, number> = {};
    for (const name of ['ok', 'error'] as const) {
      const value = d[name];
      if (value !== undefined && value !== 0) add[name] = value;
    }
    const key = keys.runCounterShard(tenantId, runId, shard);
    if (Object.keys(add).length === 0) return;
    const set = runCounterIdentity(tenantId, runId, shard, this.#now(), this.#retention);
    await this.#update(key, { set, add });
  }

  /**
   * Sums the 16 shards (REQ-TRK-003). A query can miss work that moves between shards while it
   * reads, so its zero is only a hint; a snapshot reads all shards at one moment.
   */
  async getRunCounts(
    tenantId: string,
    runId: string,
    options: { snapshot?: boolean } = {},
  ): Promise<RunCounts> {
    const shards =
      options.snapshot === true
        ? await this.#snapshotShards(tenantId, runId)
        : await this.#queryAll(keys.run(tenantId, runId).PK, prefixes.runCounterShards);
    const total: RunCounts = { pending: 0, ok: 0, error: 0 };
    for (const item of shards) {
      const counts = decodeRunCounts(item);
      total.pending += counts.pending;
      total.ok += counts.ok;
      total.error += counts.error;
    }
    return total;
  }

  async #snapshotShards(tenantId: string, runId: string): Promise<Item[]> {
    const shardKeys = Array.from({ length: RUN_COUNTER_SHARDS }, (_, n) =>
      keys.runCounterShard(tenantId, runId, n),
    );
    const items = await retryConflicts(() => this.#table.transactGet(shardKeys));
    return items.filter((item): item is Item => this.#live(item) !== null);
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
    if (current.open === true) throw conflict('Run is still open', { runId });
    const next: Run = { ...current, ...result };
    await onCondition(
      () =>
        this.#put(encodeRun(next, this.#retention), {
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
      bytes: 0,
      ...(parsed.flushAt === undefined ? {} : { flushAt: parsed.flushAt }),
    };
    return onCondition(
      async () => {
        await this.#put(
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

  /**
   * Member put, count increment and size added to `bytes` in one transaction (CR-040: the size
   * rides on the write that counts the member); a repeated member is a no-op.
   */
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
          changes: { add: { memberCount: 1, bytes: member.size } },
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
          await this.#update(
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
    const counter = await this.#update(keys.counter(tenantId, key), {
      set: counterIdentity(tenantId, key),
      add: { value: 1 },
    });
    const value = decodeCounter(counter).value;
    const allocation: CounterAllocation = { ...o, key, value };
    return onCondition(
      async () => {
        await this.#put(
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

  /**
   * CR-040: the three steps of `allocateCounter` with `ADD value :count`. The allocation item
   * keeps the first value and `count`; a repeat with another `count` is CONFLICT.
   */
  async allocateCounterRange(
    tenantId: string,
    key: string,
    owner: { artifactId: string; callIndex: number },
    count: number,
  ): Promise<bigint> {
    parseInput(counterKeySchema, key, 'counter key');
    const o = parseInput(
      z.object({ artifactId: idSchema, callIndex: z.number().int().nonnegative() }),
      owner,
      'counter owner',
    );
    const n = parseInput(counterRangeCountSchema, count, 'counter range count');
    const allocationKey = keys.counterAllocation(tenantId, o.artifactId, key, o.callIndex);
    const stored = (item: Item): bigint => {
      const range = decodeCounterRange(item);
      if (range.count !== n) {
        throw conflict('Counter allocation has another count', {
          key,
          callIndex: o.callIndex,
          count: range.count,
        });
      }
      return range.first;
    };
    const existing = await this.#get(allocationKey);
    if (existing !== null) return stored(existing);
    const counter = await this.#update(keys.counter(tenantId, key), {
      set: counterIdentity(tenantId, key),
      add: { value: n },
    });
    const first = decodeCounter(counter).value - BigInt(n) + 1n;
    const allocation: CounterAllocation = { ...o, key, value: first };
    return onCondition(
      async () => {
        await this.#put(
          encodeCounterAllocation(tenantId, allocation, this.#now(), this.#retention, n),
          this.#absent(),
        );
        return first;
      },
      // A concurrent call with the same owner won; its range stands.
      async () => {
        const winner = await this.#get(allocationKey);
        if (winner === null) throw conflict('Counter allocation changed', { key });
        return stored(winner);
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
    await this.#put(encodeCounter(tenantId, key, value));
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
        await this.#put(encodeInboundSeen(tenantId, entry), this.#absent());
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
        await this.#put(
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

  async listStaleQueued(
    shard: RunCounterShard,
    before: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>> {
    parseInput(
      z
        .number()
        .int()
        .min(0)
        .max(QUEUED_SHARDS - 1),
      shard,
      'queued shard',
    );
    const skBelow = parseInput(isoSchema, before, 'queued cut-off');
    const result = await this.#table.queryIndex({
      index: 'GSI5',
      pk: indexPk.gsi5(shard),
      skBelow,
      ...this.#pageRequest(page),
    });
    return this.#page(result, decodeArtifact);
  }

  async listStaleMergeFiles(
    shard: RunCounterShard,
    before: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>> {
    parseInput(
      z
        .number()
        .int()
        .min(0)
        .max(QUEUED_SHARDS - 1),
      shard,
      'merge file shard',
    );
    const skBelow = parseInput(isoSchema, before, 'merge file cut-off');
    const result = await this.#table.queryIndex({
      index: 'GSI5',
      pk: indexPk.gsi5Merge(shard),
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
      () => this.#put(item, this.#stateCondition(expected)),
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
        this.#delete(
          keys.stateEntry(tenantId, namespace, key),
          expectVersion === undefined ? undefined : this.#stateCondition(expectVersion),
        ),
      async () => {
        throw conflict('State entry version changed', { namespace });
      },
    );
  }

  /**
   * CR-095: one atomic update in the common case. The update creates a missing entry, or adds to
   * a live counter entry that has room. Only when its condition fails does a read tell an expired
   * entry (started afresh), a JSON entry (CONFLICT) and a full counter (refusal) apart.
   */
  async incrementState(
    tenantId: string,
    namespace: string,
    key: string,
    options: { by: number; max?: number; ttlSeconds: number },
  ): Promise<StateIncrement> {
    const input = parseInput(
      stateIncrementSchema,
      { namespace, key, ...options },
      'state increment',
    );
    const itemKey = keys.stateEntry(tenantId, input.namespace, input.key);
    const ceiling = Math.min(input.max ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const room = ceiling - input.by;
    const tooLarge = () =>
      new SpurError('CONFIG_INVALID', 'State counter would pass the largest safe integer', {
        details: { namespace: input.namespace },
      });
    if (room < 0) {
      if (input.max === undefined) throw tooLarge();
      return { incremented: false };
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const now = this.#now();
      const nowEpoch = this.#nowEpoch();
      const ttl = ttlAfterSeconds(now, input.ttlSeconds);
      const fields = {
        type: 'stateEntry',
        tenantId,
        namespace: input.namespace,
        key: input.key,
        expiresAt: new Date(Date.parse(now) + input.ttlSeconds * 1000).toISOString(),
        ttl,
      };
      const liveCounterWithRoom: Condition = {
        and: [
          { or: [{ notExists: 'ttl' }, { attr: 'ttl', op: '>', value: nowEpoch }] },
          { notExists: 'value' },
          { or: [{ notExists: 'n' }, { attr: 'n', op: '<=', value: room }] },
        ],
      };
      try {
        const item = await this.#update(
          itemKey,
          { add: { n: input.by, version: 1 }, set: fields },
          { or: [{ notExists: 'PK' }, liveCounterWithRoom] },
        );
        return { incremented: true, value: Number(item.n) };
      } catch (error) {
        if (!isConditionFailed(error)) throw error;
      }
      const current = await this.#get(itemKey);
      if (current === null) {
        // Expired but not yet removed by DynamoDB TTL: start the entry afresh.
        const fresh = { ...itemKey, ...fields, n: input.by, version: 1 };
        const created = await onCondition(
          async () => {
            await this.#put(fresh, this.#absent());
            return true;
          },
          async () => false,
        );
        if (created) return { incremented: true, value: input.by };
        continue;
      }
      if (current.value !== undefined) {
        throw conflict('State entry holds a JSON value', { namespace: input.namespace });
      }
      // Recreated by another caller since the update: try again.
      if (Number(current.n ?? 0) <= room) continue;
      if (input.max === undefined) throw tooLarge();
      return { incremented: false };
    }
    throw conflict('State entry kept changing', { namespace: input.namespace });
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
        this.#put(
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
