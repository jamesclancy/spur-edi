import type {
  AckState,
  ArtifactKind,
  Direction,
  Editype,
  ErrorCode,
  RunTrigger,
  Stage,
  Status,
} from '@spur/domain';

// Every method here reaches one or more item types of the section 7 tracking table. Keys are
// built only in packages/tracking (REQ-TRK-001); callers pass ids, never keys. Timestamps are
// ISO 8601 UTC strings from the Clock port.

/** A byte range inside a file object or a record inside a chunk object (REQ-BLOB-004). */
export interface ArtifactBlobRef {
  key: string;
  offset?: number;
  length?: number;
}

export interface ArtifactError {
  code: ErrorCode;
  message: string;
  /** For MAPPING_FAILED: the tenant's own code from ctx.fail. */
  tenantCode?: string;
  details?: Record<string, unknown>;
}

/** Artifact item, `T#<t>#A#<id>` / `META`. */
export interface Artifact {
  tenantId: string;
  id: string;
  kind: ArtifactKind;
  direction: Direction;
  stage: Stage;
  status: Status;
  editype?: Editype;
  messageType?: string;
  fromPartnerId?: string;
  toPartnerId?: string;
  businessRef?: string;
  controlRef?: string;
  test: boolean;
  filename?: string;
  blob?: ArtifactBlobRef;
  tree?: ArtifactBlobRef;
  runId: string;
  routeId?: string;
  channelId?: string;
  parentIds: string[];
  mappingVersionId?: string;
  /**
   * Lease takes counted with `countAttempt` at the current stage; 0 after a stage change
   * (`completeStage` with `stage`) and after `error -> queued` (operator retry). CR-048.
   */
  attempt: number;
  leaseUntil?: string;
  error?: ArtifactError;
  ackState: AckState;
  ackDueAt?: string;
  /** Optimistic version; every write increments it. The indexer uses it as external version. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Fields an artifact can carry beyond the identity fields; set at creation or on stage completion. */
export type ArtifactFields = Partial<
  Pick<
    Artifact,
    | 'editype'
    | 'messageType'
    | 'fromPartnerId'
    | 'toPartnerId'
    | 'businessRef'
    | 'controlRef'
    | 'test'
    | 'filename'
    | 'blob'
    | 'tree'
    | 'routeId'
    | 'channelId'
    | 'mappingVersionId'
    | 'ackState'
    | 'ackDueAt'
  >
>;

/** A new artifact. Status defaults to `queued`, attempt to 0, ackState to `none`, test to false. */
export type NewArtifact = Pick<Artifact, 'id' | 'kind' | 'direction' | 'stage' | 'runId'> &
  ArtifactFields & {
    status?: Status;
    /** False keeps the artifact out of its run's counts: only a merge batch's outbound file. Default true. */
    counted?: boolean;
  };

/** The children of one parent. */
export interface ChildGroup {
  parentId: string;
  children: NewArtifact[];
}

/** Outcome of a stage, applied with a condition on `expectVersion` (REQ-ENG-005). */
export interface StageResult {
  status: 'ok' | 'error' | 'discarded';
  expectVersion: number;
  /** New stage when the artifact itself advances (for example a file reaching `enveloped`). */
  stage?: Stage;
  error?: ArtifactError;
  fields?: ArtifactFields;
}

/** Guarded status change for operator actions and crash recovery (section 8 table). */
export interface StatusChange {
  from: Status;
  to: Status;
  expectVersion?: number;
  /** Stage to restart at, for operator retry. */
  stage?: Stage;
  /**
   * The run the artifact moves to. Required for `error -> queued` and different from its current
   * run; rejected for every other move (CONFIG_INVALID). The artifact is counted in the new run.
   */
  runId?: string;
}

/** Acknowledgement-state change for matching and the overdue sweep (REQ-ACK-003, REQ-ACK-004; CR-034). */
export interface AckStateChange {
  /** The states the artifact may be in; CONFLICT otherwise. `none` admits a file nobody waited for (CR-032). */
  from: AckState[];
  to: 'accepted' | 'partial' | 'rejected' | 'overdue';
  /** Optional optimistic version; CONFLICT on mismatch. */
  expectVersion?: number;
  /** Only with `to: 'rejected'` (Q-258 point 2): set on the artifact. CONFIG_INVALID otherwise. */
  error?: ArtifactError;
}

/** Child link item, `T#<t>#A#<parentId>` / `C#<childId>`. */
export interface ChildLink {
  parentId: string;
  childId: string;
  kind: ArtifactKind;
  stage: Stage;
  status: Status;
}

/** Event item, `T#<t>#A#<id>` / `E#<isoTime>#<seq>`. State changes and errors only. */
export interface ArtifactEvent {
  artifactId: string;
  at: string;
  seq: number;
  level: 'info' | 'warn' | 'error';
  code?: string;
  message: string;
  data?: Record<string, unknown>;
}
export type NewArtifactEvent = Omit<ArtifactEvent, 'artifactId' | 'seq'>;

/** Cursor paging for key-ordered reads. */
export interface KeyPageRequest {
  limit?: number;
  cursor?: string;
}
export interface KeyPage<T> {
  items: T[];
  /** Absent on the last page. */
  cursor?: string;
}

/** Run item, `T#<t>#R#<runId>` / `META`. */
export interface Run {
  tenantId: string;
  id: string;
  trigger: RunTrigger;
  routeId?: string;
  status: 'running' | 'ok' | 'error';
  /** True while its starter may still add root artifacts; the run cannot complete. */
  open?: boolean;
  startedAt: string;
  endedAt?: string;
}
export type NewRun = Pick<Run, 'id' | 'trigger' | 'routeId' | 'open' | 'startedAt'>;

/** `runs(filter)` of section 13; the tenant id is passed separately (CR-033). */
export interface RunListFilter {
  trigger?: RunTrigger[];
  status?: Run['status'][];
  routeId?: string;
  /** ISO 8601 instants on `startedAt`, inclusive `from`, exclusive `to`. */
  from?: string;
  to?: string;
}

/** Run counter shard item, `T#<t>#R#<runId>` / `N#<00..15>` (REQ-TRK-003). */
export type RunCounterShard = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;
export interface RunCounts {
  pending: number;
  ok: number;
  error: number;
}

/** Merge batch item, `T#<t>#MB#<mergeKey>` / `B#<batchId>`. */
export interface MergeBatch {
  mergeKey: string;
  batchId: string;
  status: 'open' | 'flushing' | 'flushed';
  flushAt?: string;
  memberCount: number;
  /** The sum of the members' `size`. */
  bytes: number;
}

/** Merge member item, `T#<t>#MB#<mergeKey>` / `M#<batchId>#<artifactId>`. */
export interface MergeMember {
  mergeKey: string;
  batchId: string;
  artifactId: string;
  ref: ArtifactBlobRef;
  /** The serialized document's size in bytes. */
  size: number;
}

/** Counter item, `T#<t>#CTR#<key>` / `META`. */
export interface CounterValue {
  key: string;
  value: bigint;
}

/** Counter allocation item, `T#<t>#A#<artifactId>` / `CTR#<key>#<callIndex>` (REQ-SCR-007). */
export interface CounterAllocation {
  artifactId: string;
  key: string;
  callIndex: number;
  value: bigint;
}

/** Inbound seen item, `T#<t>#SEEN#<channelId>#<sha256>` / `<filename>` (REQ-CH-003). */
export interface InboundSeen {
  channelId: string;
  sha256: string;
  filename: string;
  firstArtifactId: string;
  seenAt: string;
}
export interface NewInboundSeen extends Omit<InboundSeen, 'firstArtifactId'> {
  artifactId: string;
  /** Duplicate window; the item expires after it. */
  ttlSeconds: number;
}

/** Control number item, `T#<t>#CN#<partnerId>#<standard>#<level>#<direction>` / `<value>`. */
export interface ControlNumberKey {
  partnerId: string;
  standard: 'x12' | 'edifact' | 'tradacoms';
  /** For example `interchange`, `group`, `message`. */
  level: string;
  direction: Direction;
  value: string;
}
export interface ControlNumber extends ControlNumberKey {
  artifactId: string;
}

/** Result of a conditional put that may hit an existing item. */
export interface FirstWrite {
  /** The artifact id stored by the first write; equals the caller's id when `duplicate` is false. */
  artifactId: string;
  duplicate: boolean;
}

/** State entry item, `T#<t>#ST#<namespace>` / `<key>` (REQ-ST-001). */
export interface StateEntry {
  namespace: string;
  key: string;
  /** JSON value, at most 64 KB serialized. */
  value: unknown;
  version: number;
  expiresAt?: string;
}

/** The answer of `incrementState` (CR-095). */
export type StateIncrement =
  | { incremented: true; value: number }
  /** `value + by` would have passed `max`; nothing was written. */
  | { incremented: false };

/** One buffered `ctx.counters.next` call (REQ-SCR-006, REQ-SCR-007). */
export interface CounterCall {
  key: string;
  callIndex: number;
  /** Value the script saw; committing fails with CONFLICT if the counter moved meanwhile. */
  value: bigint;
}

/** One buffered `ctx.state.set` or `ctx.state.delete` call. */
export type StateWrite =
  | {
      op: 'set';
      namespace: string;
      key: string;
      value: unknown;
      ttlSeconds?: number;
      expectVersion: number | null;
    }
  | { op: 'delete'; namespace: string; key: string; expectVersion: number | null };

/** A document's buffered side effects, committed in one transaction of at most 100 items. */
export interface SideEffects {
  counters: CounterCall[];
  state: StateWrite[];
}

/** Config pointer item, `T#<t>#CFG` / `META` (REQ-ARC-006). */
export interface ConfigPointer {
  version: number;
  blobKey: string;
}

/** GSI2 shard, `ACKDUE#<yyyymmddhh>#<0..7>`. */
export type AckDueShard = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface TrackingStore {
  // DynamoDB in AWS and locally; memory for unit tests

  // Artifacts and lineage
  getArtifact(tenantId: string, id: string): Promise<Artifact | null>;
  /** Root artifact (an inbound file); conditional put, returns the existing item on a repeat. */
  createArtifact(tenantId: string, artifact: NewArtifact): Promise<Artifact>;
  /**
   * With `countAttempt: true` the same conditional update also adds 1 to `attempt`, and the
   * returned artifact carries the new count (CR-048). Without it nothing changes.
   */
  takeLease(
    tenantId: string,
    id: string,
    expect: { stage: Stage; countAttempt?: boolean },
    leaseSeconds: number,
  ): Promise<Artifact | null>;
  /** The one-group case of `writeChildGroups`. */
  writeChildren(tenantId: string, parentId: string, children: NewArtifact[]): Promise<void>;
  /**
   * Creates the children that do not exist yet, in order, each in one transaction with its run
   * count, then writes the links. Idempotent. List a child before its own children.
   */
  writeChildGroups(tenantId: string, groups: ChildGroup[]): Promise<void>;
  completeStage(tenantId: string, id: string, result: StageResult): Promise<void>;
  /** Throws ILLEGAL_TRANSITION for moves outside the section 8 table, CONFLICT on a stale version. */
  transitionStatus(tenantId: string, id: string, change: StatusChange): Promise<Artifact>;
  /**
   * Sets `ackState` without touching status, stage, run counts or lease. Conditional on `from` and,
   * when given, `expectVersion`; increments `version`. The GSI2 entry exists only while the state
   * is `expected`, so any move removes it. ILLEGAL_TRANSITION for moves outside the CR-034 table:
   * any state to `accepted`, `partial` or `rejected`, and `expected` to `overdue`. A move away from
   * `rejected` removes an `ACK_REJECTED` error; other errors stay.
   */
  updateAckState(tenantId: string, id: string, change: AckStateChange): Promise<Artifact>;
  listChildren(
    tenantId: string,
    parentId: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<ChildLink>>;
  appendEvents(tenantId: string, artifactId: string, events: NewArtifactEvent[]): Promise<void>;
  listEvents(
    tenantId: string,
    artifactId: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<ArtifactEvent>>;

  // Runs
  createRun(tenantId: string, run: NewRun): Promise<Run>;
  getRun(tenantId: string, runId: string): Promise<Run | null>;
  /**
   * GSI4 (CR-033): the tenant's runs that match `filter`, newest `startedAt` first (ties broken by
   * id, descending). A page holds at most `page.limit` runs and can hold fewer before the last
   * page; `cursor` is absent only on the last page. Never returns another tenant's runs.
   */
  listRuns(tenantId: string, filter: RunListFilter, page?: KeyPageRequest): Promise<KeyPage<Run>>;
  /** Clears `open`. Idempotent; NOT_FOUND for an unknown run. The caller then checks for zero. */
  sealRun(tenantId: string, runId: string): Promise<void>;
  /** Only for runs that own no artifacts (config import). `pending` is not accepted. */
  addRunCounts(
    tenantId: string,
    runId: string,
    shard: RunCounterShard,
    delta: Partial<Pick<RunCounts, 'ok' | 'error'>>,
  ): Promise<void>;
  /**
   * Sums all 16 shards. With `snapshot`, reads them in one transaction. Only a snapshot with
   * `pending` 0 on a run that is not open proves the run has no work left.
   */
  getRunCounts(
    tenantId: string,
    runId: string,
    options?: { snapshot?: boolean },
  ): Promise<RunCounts>;
  /** CONFLICT while the run is open, or when it already completed with another result. */
  completeRun(
    tenantId: string,
    runId: string,
    result: { status: 'ok' | 'error'; endedAt: string },
  ): Promise<Run>;

  // Merge batches
  /** Returns the open batch for the key, or creates one with `init.batchId`. */
  openMergeBatch(
    tenantId: string,
    mergeKey: string,
    init: { batchId: string; flushAt?: string },
  ): Promise<MergeBatch>;
  getMergeBatch(tenantId: string, mergeKey: string, batchId: string): Promise<MergeBatch | null>;
  /** Idempotent per artifact id. */
  addMergeMember(tenantId: string, member: MergeMember): Promise<void>;
  listMergeMembers(
    tenantId: string,
    mergeKey: string,
    batchId: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<MergeMember>>;
  /** Moves open to flushing, or flushing to flushed; CONFLICT otherwise. */
  closeMergeBatch(
    tenantId: string,
    mergeKey: string,
    batchId: string,
    to: 'flushing' | 'flushed',
  ): Promise<MergeBatch>;

  // Counters
  allocateCounter(
    tenantId: string,
    key: string,
    owner: { artifactId: string; callIndex: number },
  ): Promise<bigint>;
  /**
   * Takes `count` consecutive values of the counter in one atomic step and returns the first.
   * Idempotent per owner, as `allocateCounter`: a repeat with the same owner returns the same
   * first value and takes nothing. A repeat with the same owner and another `count` is CONFLICT.
   * `count` is 1 to 100,000.
   */
  allocateCounterRange(
    tenantId: string,
    key: string,
    owner: { artifactId: string; callIndex: number },
    count: number,
  ): Promise<bigint>;
  getCounter(tenantId: string, key: string): Promise<bigint | null>;
  listCounters(
    tenantId: string,
    prefix: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<CounterValue>>;
  resetCounter(tenantId: string, key: string, value: bigint): Promise<void>;
  listCounterAllocations(tenantId: string, artifactId: string): Promise<CounterAllocation[]>;

  // Inbound seen (REQ-CH-003) and control numbers (REQ-ENV-004)
  recordInboundSeen(tenantId: string, entry: NewInboundSeen): Promise<FirstWrite>;
  getInboundSeen(
    tenantId: string,
    key: Pick<InboundSeen, 'channelId' | 'sha256' | 'filename'>,
  ): Promise<InboundSeen | null>;
  recordControlNumber(tenantId: string, entry: ControlNumber): Promise<FirstWrite>;
  getControlNumber(tenantId: string, key: ControlNumberKey): Promise<ControlNumber | null>;

  // Acknowledgement and sweep queries
  /** GSI1: outbound artifacts by partner and control reference, oldest first. */
  findByControlRef(tenantId: string, partnerId: string, controlRef: string): Promise<Artifact[]>;
  /** GSI2: items with `ackState = expected` due in the hour bucket (`yyyymmddhh`), all tenants. */
  listAckDue(bucket: string, shard: AckDueShard, page?: KeyPageRequest): Promise<KeyPage<Artifact>>;
  /** GSI3: `processing` items whose lease ended before `before`, all tenants. */
  listExpiredLeases(
    shard: RunCounterShard,
    before: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>>;
  /**
   * GSI5 (CR-035): items with `status = queued` whose last write was before `before`, all tenants,
   * oldest first. A merge batch's file (`counted: false`, CR-031) is never listed. The index is
   * eventually consistent: a listed item may have moved on, so callers act through conditional
   * writes only.
   */
  listStaleQueued(
    shard: RunCounterShard,
    before: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>>;
  /**
   * GSI5 merge files (CR-036): merge batch files (`queued`, `counted: false`, stage `translated`,
   * CR-031) whose last write was before `before`, all tenants, oldest first. Being listed does not
   * make a file's flush due: the caller decides that from its batch and run. The index is
   * eventually consistent: a listed item may have moved on, so callers act through conditional
   * writes only.
   */
  listStaleMergeFiles(
    shard: RunCounterShard,
    before: string,
    page?: KeyPageRequest,
  ): Promise<KeyPage<Artifact>>;

  // State entries (REQ-ST-001)
  getState(tenantId: string, namespace: string, key: string): Promise<StateEntry | null>;
  /** `expectVersion` null means the entry must not exist. CONFLICT on mismatch. */
  putState(
    tenantId: string,
    entry: { namespace: string; key: string; value: unknown; ttlSeconds?: number },
    expectVersion: number | null,
  ): Promise<StateEntry>;
  deleteState(
    tenantId: string,
    namespace: string,
    key: string,
    expectVersion?: number,
  ): Promise<void>;
  /**
   * Adds `by` to the numeric state entry `<namespace>` / `<key>` of the tenant atomically, in one
   * round trip, with no read first. A missing entry counts as 0. With `max`, nothing is written
   * when the new value would be greater than `max`, and the answer is `{ incremented: false }`.
   * Every increment sets the entry's expiry to now + `ttlSeconds` (Clock port). The entry's
   * `version` goes up by 1 on each increment. `getState` returns such an entry with `value` the
   * number. CONFLICT when the entry holds a JSON value written by `putState` (CR-095).
   */
  incrementState(
    tenantId: string,
    namespace: string,
    key: string,
    options: { by: number; max?: number; ttlSeconds: number },
  ): Promise<StateIncrement>;

  // Side-effect commit (REQ-ENG-005, REQ-SCR-006)
  /** Applies counter allocations and state writes in one transaction; all or nothing. */
  commitSideEffects(tenantId: string, artifactId: string, effects: SideEffects): Promise<void>;

  // Config pointer (REQ-ARC-006)
  getConfigPointer(tenantId: string): Promise<ConfigPointer | null>;
  /** `expectPrevious` null means no pointer may exist yet. CONFLICT on mismatch. */
  setConfigPointer(
    tenantId: string,
    pointer: ConfigPointer,
    expectPrevious: number | null,
  ): Promise<void>;
}
