import type { JobChunk, JobMessage, Stage } from '@spur/domain';
import type {
  AdapterSet,
  Artifact,
  ArtifactError,
  ArtifactFields,
  BlobMeta,
  BlobStore,
  Clock,
  CompiledConfig,
  NewArtifact,
  NewArtifactEvent,
  QueueName,
  SideEffects,
} from '@spur/ports';
import type { LogSink } from './logging.ts';
import type { Metrics, MetricsSink } from './metrics.ts';
import type { TraceContext } from './trace.ts';

/** The ports the framework uses. A stage that needs another port widens this list. */
export type EngineAdapters = Pick<
  AdapterSet,
  'blobs' | 'queue' | 'tracking' | 'configSnapshots' | 'clock'
>;

export interface EngineDeps {
  adapters: EngineAdapters;
  log: LogSink;
  /** Receives one EMF JSON line per metric; stdout in Lambda, an array in tests. */
  metrics: MetricsSink;
}

/** What a stage body gets. The artifact is leased: its status is `processing`. */
export interface StageContext {
  readonly job: JobMessage;
  readonly artifact: Artifact;
  readonly config: CompiledConfig;
  readonly adapters: EngineAdapters;
  readonly clock: Clock;
  readonly log: LogSink;
  readonly metrics: Metrics;
  readonly trace: TraceContext;
  /** Id of the leased artifact's child `index` at `stage` (REQ-ENG-004). */
  childId(stage: Stage, index: number): string;
}

/** An object to write once. `meta.artifactId` names the artifact that owns the key. */
export interface PayloadWrite {
  key: string;
  body: Parameters<BlobStore['put']>[1];
  meta: Omit<BlobMeta, 'tenantId'>;
}

export interface ChildWrite {
  /** Defaults to the leased artifact; set it for grandchildren (a document's outputs). */
  parentId?: string;
  artifacts: NewArtifact[];
}

/** A new child that has already failed. */
export interface ChildError {
  artifactId: string;
  /** The stage the child is created at. */
  stage: Stage;
  error: ArtifactError;
}

/** One document's buffered counters and state writes, committed in one transaction. */
export interface DocumentSideEffects {
  /** Defaults to the leased artifact. */
  artifactId?: string;
  effects: SideEffects;
}

/** A job for a next stage. The framework adds tenant, run and trace. */
export interface NextJob {
  queue: QueueName;
  artifactId: string;
  stage: Stage;
  attempt?: number;
  chunk?: JobChunk;
  delaySeconds?: number;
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
  /** Children of this outcome to put in `error`, each with an `error` event. */
  childErrors?: ChildError[];
  sideEffects?: DocumentSideEffects[];
  jobs?: NextJob[];
  /** Appended after the flip, so a re-run never repeats them. */
  events?: NewArtifactEvent[];
  /** New stage, when the artifact itself advances. */
  stage?: Stage;
  fields?: ArtifactFields;
}

export interface StageDefinition {
  queue: QueueName;
  /** The stage the artifact is at when its job arrives; the lease requires it. */
  stage: Stage;
  run(context: StageContext): Promise<StageOutcome>;
}
