import type { Readable } from 'node:stream';
import type { ErrorCode, JobMessage, Stage } from '@spur/domain';
import { describe, expectTypeOf, it } from 'vitest';
import type {
  Artifact,
  ArtifactFilter,
  ArtifactIndexDoc,
  BlobMeta,
  BlobRef,
  BlobStore,
  Clock,
  CompiledConfig,
  ConfigSnapshots,
  Job,
  JobConsumer,
  JobHandler,
  JobQueue,
  KeyPage,
  KeyPageRequest,
  KindDirection,
  Mailer,
  MailMessage,
  NewArtifact,
  Page,
  PageRequest,
  PartnerCount,
  PresignPutMeta,
  Principal,
  QueueName,
  Run,
  RunListFilter,
  ScheduleStore,
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptOutcome,
  ScriptResult,
  ScriptRuntime,
  ScriptSession,
  SearchIndex,
  SecretStore,
  StageResult,
  StatsBucket,
  StatsResult,
  StatsSpec,
  TokenVerifier,
  TrackingStore,
} from '../src/index.ts';

// AC1: every section 4 signature, with identical names, parameter order and return types.
describe('REQ-ARC-001 section 4 port signatures', () => {
  it('REQ-ARC-001 BlobStore', () => {
    expectTypeOf<BlobStore['put']>().toEqualTypeOf<
      (key: string, body: Readable | Uint8Array, meta: BlobMeta) => Promise<BlobRef>
    >();
    expectTypeOf<BlobStore['get']>().toEqualTypeOf<
      (key: string, range?: { offset: number; length: number }) => Promise<Readable>
    >();
    expectTypeOf<BlobStore['presignGet']>().toEqualTypeOf<
      (key: string, ttlSeconds: number) => Promise<string>
    >();
    expectTypeOf<BlobStore['presignPut']>().toEqualTypeOf<
      (key: string, ttlSeconds: number, meta?: PresignPutMeta) => Promise<string>
    >();
    // CR-025: the only addition to the blob port.
    expectTypeOf<PresignPutMeta>().toEqualTypeOf<{ filename?: string; contentType?: string }>();
    expectTypeOf<BlobStore['delete']>().toEqualTypeOf<(key: string) => Promise<void>>();
    expectTypeOf<keyof BlobStore>().toEqualTypeOf<
      'put' | 'get' | 'presignGet' | 'presignPut' | 'delete'
    >();
  });

  it('REQ-ARC-001 JobQueue and JobConsumer', () => {
    expectTypeOf<JobQueue['send']>().toEqualTypeOf<
      (queue: QueueName, jobs: Job[], opts?: { delaySeconds?: number }) => Promise<void>
    >();
    expectTypeOf<JobConsumer['start']>().toEqualTypeOf<
      (handlers: Record<QueueName, JobHandler>) => Promise<() => Promise<void>>
    >();
    // CR-044 adds `large`, CR-092 `webhook`.
    expectTypeOf<QueueName>().toEqualTypeOf<
      'ingest' | 'process' | 'flush' | 'deliver' | 'large' | 'webhook'
    >();
    expectTypeOf<Job>().toEqualTypeOf<JobMessage>();
    expectTypeOf<ReturnType<JobHandler>>().toEqualTypeOf<Promise<string[]>>();
  });

  it('REQ-ARC-001 TrackingStore section 4 methods', () => {
    expectTypeOf<TrackingStore['getArtifact']>().toEqualTypeOf<
      (tenantId: string, id: string) => Promise<Artifact | null>
    >();
    expectTypeOf<TrackingStore['takeLease']>().toEqualTypeOf<
      (
        tenantId: string,
        id: string,
        expect: { stage: Stage; countAttempt?: boolean },
        leaseSeconds: number,
      ) => Promise<Artifact | null>
    >();
    expectTypeOf<TrackingStore['writeChildren']>().toEqualTypeOf<
      (tenantId: string, parentId: string, children: NewArtifact[]) => Promise<void>
    >();
    expectTypeOf<TrackingStore['completeStage']>().toEqualTypeOf<
      (tenantId: string, id: string, result: StageResult) => Promise<void>
    >();
    expectTypeOf<TrackingStore['allocateCounter']>().toEqualTypeOf<
      (
        tenantId: string,
        key: string,
        owner: { artifactId: string; callIndex: number },
      ) => Promise<bigint>
    >();
  });

  it('REQ-ARC-001 SearchIndex', () => {
    expectTypeOf<SearchIndex['upsert']>().toEqualTypeOf<
      (docs: ArtifactIndexDoc[]) => Promise<void>
    >();
    expectTypeOf<SearchIndex['query']>().toEqualTypeOf<
      (
        tenantId: string,
        filter: ArtifactFilter,
        page: PageRequest,
      ) => Promise<Page<ArtifactIndexDoc>>
    >();
    expectTypeOf<SearchIndex['aggregate']>().toEqualTypeOf<
      (tenantId: string, spec: StatsSpec) => Promise<StatsResult>
    >();
  });

  it('REQ-ARC-001 CR-001 StatsResult carries error-code counts for the whole window', () => {
    expectTypeOf<StatsResult['errorsByCode']>().toEqualTypeOf<Partial<Record<ErrorCode, number>>>();
  });

  it('REQ-ARC-001 CR-033 run list, stats by kind and direction, partners and chunk filter', () => {
    expectTypeOf<TrackingStore['listRuns']>().toEqualTypeOf<
      (tenantId: string, filter: RunListFilter, page?: KeyPageRequest) => Promise<KeyPage<Run>>
    >();
    expectTypeOf<StatsBucket['byKindDirection']>().toEqualTypeOf<
      Partial<Record<KindDirection, number>>
    >();
    expectTypeOf<KindDirection>().toEqualTypeOf<
      'file:in' | 'file:out' | 'document:in' | 'document:out'
    >();
    expectTypeOf<StatsBucket['filesSent']>().toEqualTypeOf<number>();
    expectTypeOf<StatsBucket['ackOverdue']>().toEqualTypeOf<number>();
    expectTypeOf<StatsResult['byPartner']>().toEqualTypeOf<PartnerCount[] | undefined>();
    expectTypeOf<StatsSpec['topPartners']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ArtifactFilter['includeChunks']>().toEqualTypeOf<boolean | undefined>();
  });

  it('REQ-ARC-001 ConfigSnapshots, ScheduleStore and SecretStore', () => {
    expectTypeOf<ConfigSnapshots['current']>().toEqualTypeOf<
      (tenantId: string) => Promise<CompiledConfig>
    >();
    expectTypeOf<ConfigSnapshots['publish']>().toEqualTypeOf<
      (tenantId: string, config: CompiledConfig) => Promise<number>
    >();
    expectTypeOf<ScheduleStore['upsert']>().toEqualTypeOf<
      (id: string, cron: string, timezone: string, target: Job) => Promise<void>
    >();
    expectTypeOf<ScheduleStore['remove']>().toEqualTypeOf<(id: string) => Promise<void>>();
    expectTypeOf<SecretStore['get']>().toEqualTypeOf<
      (ref: string) => Promise<Record<string, string>>
    >();
    expectTypeOf<SecretStore['put']>().toEqualTypeOf<
      (ref: string, value: Record<string, string>) => Promise<string>
    >();
    // CR-088
    expectTypeOf<SecretStore['delete']>().toEqualTypeOf<(ref: string) => Promise<void>>();
  });

  it('REQ-ARC-001 Clock, Mailer and TokenVerifier', () => {
    expectTypeOf<Clock['now']>().toEqualTypeOf<() => Date>();
    expectTypeOf<Mailer['send']>().toEqualTypeOf<(msg: MailMessage) => Promise<void>>();
    expectTypeOf<TokenVerifier['verify']>().toEqualTypeOf<(bearer: string) => Promise<Principal>>();
  });

  it('REQ-SCR-014 ScriptRuntime and ScriptSession', () => {
    expectTypeOf<ScriptRuntime['open']>().toEqualTypeOf<
      (limits: ScriptLimits) => Promise<ScriptSession>
    >();
    expectTypeOf<ScriptSession['run']>().toEqualTypeOf<
      (bundle: ScriptBundle, input: ScriptInput, host: ScriptHost) => Promise<ScriptResult>
    >();
    expectTypeOf<ScriptSession['close']>().toEqualTypeOf<() => Promise<void>>();
    expectTypeOf<keyof ScriptRuntime>().toEqualTypeOf<'open'>();
    expectTypeOf<keyof ScriptSession>().toEqualTypeOf<'run' | 'close'>();
  });

  it('REQ-SCR-003 ScriptOutcome error codes include MAPPING_LIMIT (CR-026)', () => {
    type ErrorOutcome = Extract<ScriptOutcome, { kind: 'error' }>;
    expectTypeOf<ErrorOutcome['code']>().toEqualTypeOf<
      'MAPPING_ERROR' | 'MAPPING_TIMEOUT' | 'MAPPING_MEMORY' | 'MAPPING_LIMIT' | 'FIELD_MISSING'
    >();
    expectTypeOf<ErrorOutcome['code']>().toExtend<ErrorCode>();
  });

  it('REQ-ARC-001 CompiledConfig carries the REQ-ARC-006 sections (Q-006)', () => {
    expectTypeOf<keyof CompiledConfig>().toEqualTypeOf<
      | 'tenantId'
      | 'version'
      | 'checksum'
      | 'builtAt'
      | 'routes'
      | 'translationRules'
      | 'grammars'
      | 'mappingBundles'
      | 'codeLists'
      | 'envelopeProfiles'
      | 'partners'
      | 'partnerGroups'
      | 'channels'
      | 'alertRules'
      | 'webhooks'
    >();
    // CR-092: subscriptions carry a SecretStore ref, never a URL or a secret.
    expectTypeOf<CompiledConfig['webhooks'][number]>().toHaveProperty('secretRef');
    expectTypeOf<CompiledConfig['webhooks'][number]>().not.toHaveProperty('url');
    expectTypeOf<CompiledConfig['channels'][number]>().toHaveProperty('secretRef');
    expectTypeOf<CompiledConfig['channels'][number]>().not.toHaveProperty('secret');
  });
});
