import type { ChannelRegistry } from '@spur/channels';
import type { DocumentJob, Editype, JobChunk, MergePolicy, Stage } from '@spur/domain';
import type {
  AdapterSet,
  Artifact,
  ArtifactBlobRef,
  ArtifactError,
  ArtifactFields,
  BlobMeta,
  Clock,
  CompiledConfig,
  NewArtifact,
  NewArtifactEvent,
  QueueName,
  Run,
  SideEffects,
} from '@spur/ports';
import type { LogSink } from './logging.ts';
import type { Metrics, MetricsSink } from './metrics.ts';
import type { TraceContext } from './trace.ts';

/** The ports the framework uses. A stage that needs another port widens this list. */
export type EngineAdapters = Pick<
  AdapterSet,
  'blobs' | 'queue' | 'tracking' | 'configSnapshots' | 'secrets' | 'clock' | 'scripts'
>;

export interface EngineDeps {
  adapters: EngineAdapters;
  /** Channel types the worker registered at start-up. */
  channels: ChannelRegistry;
  /**
   * Runs once a run has no work left and before it completes, after the engine has sent the flush
   * jobs of the run's `per-run` merge batches (WP-306b). It must be safe to repeat (CR-031).
   */
  beforeRunCompletes?: (adapters: EngineAdapters, run: Run) => Promise<void>;
  log: LogSink;
  /** Receives one EMF JSON line per metric; stdout in Lambda, an array in tests. */
  metrics: MetricsSink;
  /** The Lambda size cap in bytes; `maxFileBytesFrom(env)` reads it. Default 50 MB (NFR-06). */
  maxFileBytes?: number;
  /**
   * The large-file cap (CR-044); `largeFileMaxBytesFrom(env)` reads it. Files above
   * `maxFileBytes` and up to this run on the `large` queue. Default `maxFileBytes`: no large path.
   */
  largeFileMaxBytes?: number;
  /** The lease of a `large` job in seconds (CR-044). Default `LARGE_LEASE_SECONDS`, 4 hours. */
  largeLeaseSeconds?: number;
  /**
   * Attempts of a `large` job before its file fails (CR-048); `largeAttemptLimitFrom(env)` reads
   * it. Default `DEFAULT_LARGE_ATTEMPT_LIMIT`, 3.
   */
  largeAttemptLimit?: number;
}

/** What a stage body gets. The artifact is leased: its status is `processing`. */
export interface StageContext {
  readonly job: DocumentJob;
  readonly artifact: Artifact;
  /** The last automatic attempt: a retryable error now ends in `error` instead of a redelivery. */
  readonly lastAttempt: boolean;
  readonly config: CompiledConfig;
  readonly adapters: EngineAdapters;
  readonly channels: ChannelRegistry;
  readonly clock: Clock;
  readonly log: LogSink;
  readonly metrics: Metrics;
  readonly trace: TraceContext;
  /** Id of the leased artifact's child `index` at `stage` (REQ-ENG-004). */
  childId(stage: Stage, index: number): string;
}

/** What a stage gets when its body could not start. */
export type NotRunContext = Pick<StageContext, 'artifact' | 'adapters' | 'clock' | 'log'>;

/**
 * An object to write once. `meta.artifactId` names the artifact that owns the key. The body is
 * bytes, not a stream, so a re-run can compare it with an object it finds stored (Q-272).
 */
export interface PayloadWrite {
  key: string;
  body: Uint8Array;
  meta: Omit<BlobMeta, 'tenantId'>;
}

export interface ChildWrite {
  /** Defaults to the leased artifact; set it for grandchildren (a document's outputs). */
  parentId?: string;
  artifacts: NewArtifact[];
}

/** A new child whose stage has already ended in `error` or, through `ctx.skip()`, `discarded`. */
export type ChildResult = {
  artifactId: string;
  /** The stage the child is created at. */
  stage: Stage;
} & ({ status: 'error'; error: ArtifactError } | { status: 'discarded'; reason: string });

/** One document's buffered counters and state writes, committed in one transaction. */
export interface DocumentSideEffects {
  /** Defaults to the leased artifact. */
  artifactId?: string;
  effects: SideEffects;
}

/** A job for a next stage. The framework adds tenant, run and trace; the run is the artifact's. */
export interface NextJob {
  queue: QueueName;
  artifactId: string;
  stage: Stage;
  attempt?: number;
  chunk?: JobChunk;
  delaySeconds?: number;
}

/**
 * An outbound document to add to a merge batch (section 8 stage 4, WP-306b). The document is created,
 * or is the leased artifact, before the member is added.
 */
export interface MergeWrite {
  documentId: string;
  /** The document's serialized form: an `output` record of a chunk object. */
  ref: ArtifactBlobRef;
  /** The serialized document's size in bytes, stored on its merge member (CR-040). SPEC-Q-450 */
  size: number;
  leg: {
    id: string;
    channelId: string;
    mergePolicy: Exclude<MergePolicy, { kind: 'none' }>;
  };
  /** What the batch's file carries: the merge key's parts, and the rest of the first document's. */
  file: {
    editype: Editype;
    messageType?: string;
    toPartnerId?: string;
    fromPartnerId?: string;
    routeId?: string;
    test: boolean;
  };
  /**
   * The TRADACOMS file group the document belongs to (WP-703b): the join adds a group's documents
   * to one batch together.
   */
  group?: string;
}

/** Puts the leased artifact back to `queued` and sends its own job again after a delay. */
export interface StageRequeue {
  /** 1 to 900 seconds; long enough that the job cannot arrive before the lease is released. */
  delaySeconds: number;
  /** The new job's attempt number. */
  attempt: number;
  /** Appended before the job is sent, so the next run can read them. */
  events?: NewArtifactEvent[];
}

/**
 * The result an inbound acknowledgement gives an outbound file (REQ-ACK-003, CR-034). The latest
 * replaces an earlier one (CR-034 decision 1); a file that already has it is left alone, so a re-run
 * writes nothing.
 */
export interface AckResultWrite {
  artifactId: string;
  ackState: 'accepted' | 'partial' | 'rejected';
  /** Only with `rejected`: the `ACK_REJECTED` error (Q-258 point 2). */
  error?: ArtifactError;
}

/** Everything a stage body wants written; it writes nothing itself (REQ-ENG-005). */
export interface StageOutcome {
  /** Defaults to `ok`. */
  status?: 'ok' | 'error' | 'discarded';
  /** Required with status `error`. */
  error?: ArtifactError;
  payloads?: PayloadWrite[];
  /** Written in order, so list a child before its own children. */
  children?: ChildWrite[];
  /** Children of this outcome to put in `error` or `discarded`, each with an event. */
  childResults?: ChildResult[];
  sideEffects?: DocumentSideEffects[];
  /** Documents to add to merge batches, after the children and before the next jobs. */
  merges?: MergeWrite[];
  /** Acknowledgement results for outbound files (REQ-ACK-003), after the merges, before the jobs. */
  ackResults?: AckResultWrite[];
  jobs?: NextJob[];
  /** Appended after the flip, so a re-run never repeats them. */
  events?: NewArtifactEvent[];
  /** Like `events`, on another artifact: the received file, for the job of one of its chunks. */
  otherEvents?: { artifactId: string; events: NewArtifactEvent[] }[];
  /** New stage, when the artifact itself advances. */
  stage?: Stage;
  fields?: ArtifactFields;
}

export interface StageDefinition {
  queue: QueueName;
  /** The stage the artifact is at when its job arrives; the lease requires it. */
  stage: Stage;
  run(context: StageContext): Promise<StageOutcome | { requeue: StageRequeue }>;
  /**
   * Called when a leased artifact's job fails before `run` starts, for example because the config
   * snapshot cannot be loaded. It must not throw. The job then settles by the retry rules.
   */
  notRun?(context: NotRunContext): Promise<void>;
}
