import type { Readable } from 'node:stream';
import type { ChannelRegistry, IncomingFile } from '@spur/channels';
import { ERROR_CATALOGUE, type ErrorCode, isErrorCode, isSpurError } from '@spur/domain';
import {
  checkRun,
  createRunFunctions,
  type EngineAdapters,
  type LogSink,
  type MetricsSink,
  type RunFunctions,
  readCdxRecord,
} from '@spur/engine';
import {
  type ActionsSource,
  type ArtifactEventRec,
  type ArtifactRec,
  apiError,
  type CursorPage,
  DISCARD_REFUSED,
  DISCARDED_EVENT_CODE,
  type DiscardResult,
  forbidden,
  type Principal,
  type RunActionResult,
  type RunRec,
  type RunsSource,
  type StatsPointShape,
  type StatsSource,
  type UserErrorShape,
} from '@spur/graphql';
import type {
  Artifact,
  ArtifactIndexDoc,
  BlobStore,
  KeyPage,
  KeyPageRequest,
  Run,
  SearchIndex,
  TrackingStore,
} from '@spur/ports';

/** Pages of children or events read for one artifact; the rest is left out. */
export const MAX_LINEAGE_PAGES = 10;
const LINEAGE_PAGE = 100;

export type MonitoringTracking = Pick<
  TrackingStore,
  'getArtifact' | 'listChildren' | 'listEvents' | 'getRun' | 'getRunCounts' | 'listRuns'
>;

export interface MonitoringDeps {
  tracking: MonitoringTracking;
  search: Pick<SearchIndex, 'query' | 'aggregate'>;
  blobs: Pick<BlobStore, 'get' | 'presignGet'>;
  /** Most nodes `trace` returns; the resolver's default when absent. */
  traceNodeCap?: number;
}

function tenantOf(tenantId: string | null): () => string {
  return () => {
    if (tenantId === null) throw forbidden('Choose a tenant first');
    return tenantId;
  };
}

/** Tracking or index fields as the GraphQL record; the index has no blob, so no byte size. */
export function artifactRecord(a: Artifact | ArtifactIndexDoc): ArtifactRec {
  const blob = 'blob' in a ? a.blob : undefined;
  const error = a.error;
  const entry = error && isErrorCode(error.code) ? ERROR_CATALOGUE[error.code] : undefined;
  return {
    id: a.id,
    kind: a.kind,
    direction: a.direction,
    stage: a.stage,
    status: a.status,
    editype: a.editype ?? null,
    messageType: a.messageType ?? null,
    fromPartnerId: a.fromPartnerId ?? null,
    toPartnerId: a.toPartnerId ?? null,
    businessRef: a.businessRef ?? null,
    controlRef: a.controlRef ?? null,
    test: a.test,
    filename: a.filename ?? null,
    byteSize: blob?.length ?? null,
    routeId: a.routeId ?? null,
    channelId: a.channelId ?? null,
    runId: a.runId,
    mappingVersionId: a.mappingVersionId ?? null,
    error: error
      ? {
          code: error.code,
          message: error.message,
          severity: entry?.severity ?? 'error',
          retryable: entry?.retryable ?? false,
          help: entry?.help ?? null,
          tenantCode: error.tenantCode ?? null,
          details: error.details ?? null,
        }
      : null,
    ackState: a.ackState,
    ackDueAt: a.ackDueAt ?? null,
    parentIds: a.parentIds,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

async function allPages<T>(
  read: (page: KeyPageRequest) => Promise<KeyPage<T>>,
  maxPages: number,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < maxPages; n++) {
    const page = await read({ limit: LINEAGE_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    out.push(...page.items);
    cursor = page.cursor;
    if (cursor === undefined) break;
  }
  return out;
}

/** SPEC-Q-026: an invalid search argument is the client's error, not INTERNAL. */
async function searchInput<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isSpurError(error) && error.code === 'FIELD_INVALID') {
      throw apiError('BAD_USER_INPUT', error.message);
    }
    throw error;
  }
}

/**
 * A store cursor the store cannot use is the client's error, not INTERNAL (WP-504 review): the
 * keyset cursor wraps the store cursor, so a forged one reaches the store. The tracking store
 * rejects an unreadable cursor with CONFIG_INVALID; DynamoDB rejects a readable one that is not
 * a key of the index with a ValidationException, matched by name so no AWS SDK import is needed.
 */
async function storeCursorInput<T>(cursor: string | null, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (cursor === null) throw error;
    const badCursor =
      (isSpurError(error) && error.code === 'CONFIG_INVALID') ||
      (error instanceof Error && error.name === 'ValidationException');
    if (badCursor) throw apiError('BAD_USER_INPUT', 'Invalid cursor');
    throw error;
  }
}

/** A tracking-store run as the GraphQL record, with its counts. */
async function runRecordOf(
  tracking: Pick<TrackingStore, 'getRunCounts'>,
  tenantId: string,
  run: Run,
): Promise<RunRec> {
  return {
    id: run.id,
    trigger: run.trigger,
    status: run.status,
    routeId: run.routeId ?? null,
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? null,
    counts: await tracking.getRunCounts(tenantId, run.id),
  };
}

/**
 * Artifacts and runs of one request's tenant (WP-504): lists from the search index, everything
 * else from the tracking store (REQ-API-011, REQ-TRK-005). The tenant id comes from the
 * principal only and is passed to every store call (REQ-SEC-001, REQ-SRCH-002).
 */
export function trackingRunsSource(deps: MonitoringDeps, tenantId: string | null): RunsSource {
  const tenant = tenantOf(tenantId);
  const { tracking } = deps;
  const runRecord = (run: Run) => runRecordOf(tracking, tenant(), run);
  const getArtifact = (id: string) => tracking.getArtifact(tenant(), id);
  return {
    ...(deps.traceNodeCap === undefined ? {} : { traceNodeCap: deps.traceNodeCap }),
    getRuns: (ids) =>
      Promise.all(
        ids.map(async (id) => {
          const run = await tracking.getRun(tenant(), id);
          return run === null ? null : runRecord(run);
        }),
      ),
    async listRuns(filter, first, after) {
      const page = await storeCursorInput(after, () =>
        tracking.listRuns(tenant(), filter, {
          limit: first,
          ...(after === null ? {} : { cursor: after }),
        }),
      );
      return {
        items: await Promise.all(page.items.map(runRecord)),
        endCursor: page.cursor ?? null,
        hasNextPage: page.cursor !== undefined,
      };
    },
    getArtifacts: (ids) =>
      Promise.all(
        ids.map(async (id) => {
          const a = await getArtifact(id);
          return a === null ? null : artifactRecord(a);
        }),
      ),
    childrenOf: (parentIds) =>
      Promise.all(
        parentIds.map(async (parentId) => {
          const links = await allPages(
            (page) => tracking.listChildren(tenant(), parentId, page),
            MAX_LINEAGE_PAGES,
          );
          const children = await Promise.all(links.map((l) => getArtifact(l.childId)));
          return children.flatMap((c) => (c === null ? [] : [artifactRecord(c)]));
        }),
      ),
    async searchArtifacts(filter, first, after): Promise<CursorPage<ArtifactRec>> {
      const page = await searchInput(() =>
        deps.search.query(
          tenant(),
          { ...filter, includeChunks: false },
          { first, ...(after === null ? {} : { after }) },
        ),
      );
      return {
        items: page.items.map(artifactRecord),
        endCursor: page.endCursor ?? null,
        hasNextPage: page.hasNextPage,
      };
    },
    async eventsOf(artifactId): Promise<ArtifactEventRec[]> {
      const events = await allPages(
        (page) => tracking.listEvents(tenant(), artifactId, page),
        MAX_LINEAGE_PAGES,
      );
      return events.map((e) => ({
        at: e.at,
        level: e.level,
        code: e.code ?? null,
        message: e.message,
        data: e.data ?? null,
      }));
    },
    async tree(artifactId) {
      const a = await getArtifact(artifactId);
      if (a === null || a.kind !== 'document' || a.tree === undefined) return null;
      // REQ-BLOB-005: one ranged GET of the document's record in its chunk object.
      return readCdxRecord(deps.blobs, a.tree);
    },
    async downloadUrl(artifactId, ttlSeconds) {
      const a = await getArtifact(artifactId);
      if (a === null || a.blob === undefined) return null;
      // SPEC-Q-284: BlobStore.presignGet signs a whole object; a document's bytes are a range of
      // its file object, so the URL is for the object that holds them.
      return deps.blobs.presignGet(a.blob.key, ttlSeconds);
    },
  };
}

/** Dashboard statistics from the search index (WP-504, CR-001, CR-033). */
export function searchStatsSource(
  search: Pick<SearchIndex, 'aggregate'>,
  tenantId: string | null,
): StatsSource {
  const tenant = tenantOf(tenantId);
  return {
    async read({ from, to, bucket, partnerIds }) {
      // REQ-SEC-015: a scoped principal's counts are computed on its partners in the index.
      const spec = { from, to, bucket, ...(partnerIds === undefined ? {} : { partnerIds }) };
      const result = await searchInput(() => search.aggregate(tenant(), spec));
      const points: StatsPointShape[] = result.buckets.map((b) => ({
        at: b.start,
        filesReceived: b.byKindDirection['file:in'] ?? 0,
        documents:
          (b.byKindDirection['document:in'] ?? 0) + (b.byKindDirection['document:out'] ?? 0),
        filesSent: b.filesSent,
        errors: b.byStatus.error ?? 0,
        ackOverdue: b.ackOverdue,
      }));
      return {
        points,
        errorsByCode: Object.entries(result.errorsByCode).map(([key, count]) => ({
          key,
          count: count ?? 0,
        })),
      };
    },
  };
}

/** What the actions need: the API's adapter set, as the WP-309 run functions use it. */
export interface ActionDeps {
  adapters: EngineAdapters;
  log: LogSink;
  metrics: MetricsSink;
  /** The API's channel types; `runRoute` polls only a route whose adapters can poll (Q-302). */
  channels: ChannelRegistry;
  /** Built once over `adapters` when absent. */
  runs?: RunFunctions;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Errors of a run function that are the caller's, not the server's (REQ-API-004). */
const USER_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'NOT_FOUND',
  'CONFIG_INVALID',
  'ILLEGAL_TRANSITION',
  'CONFLICT',
  'FIELD_INVALID',
  'FILE_TOO_LARGE',
]);

const unknownId = (index: number): UserErrorShape => ({
  field: ['ids', String(index)],
  code: 'NOT_FOUND',
  message: 'No artifact has this id',
});

/**
 * A user error on `field` for an error of the caller's making (`fieldOf` picks the field by code);
 * anything else is thrown again, so it is an INTERNAL GraphQL error.
 */
function userError(error: unknown, fieldOf: (code: ErrorCode) => string): UserErrorShape {
  if (isSpurError(error) && USER_CODES.has(error.code)) {
    return { field: [fieldOf(error.code)], code: error.code, message: error.message };
  }
  throw error;
}

/**
 * The WP-504b actions over the WP-309 run functions (section 8 "Run modes"), for one request's
 * principal. The tenant comes from the principal only and is the only tenant any store call gets
 * (REQ-SEC-001); the actor is the API key id or else the user id.
 */
export function engineActionsSource(deps: ActionDeps, principal: Principal): ActionsSource {
  const tenant = tenantOf(principal.tenantId);
  const actor = principal.apiKeyId ?? principal.userId;
  const { adapters } = deps;
  const { tracking, clock } = adapters;
  const runs = deps.runs ?? createRunFunctions(deps);
  const record = (run: Run) => runRecordOf(tracking, tenant(), run);

  /** A run that starts or not; its error becomes a user error. */
  async function single(
    start: () => Promise<Run>,
    fieldOf: (code: ErrorCode) => string,
  ): Promise<RunActionResult> {
    try {
      return { run: await record(await start()), errors: [] };
    } catch (error) {
      return { run: null, errors: [userError(error, fieldOf)] };
    }
  }

  /**
   * One bulk run over the ids that can name an artifact; each `ItemProblem` becomes a user error at
   * the id's index in the caller's list (REQ-API-004). A malformed id is an unknown one.
   */
  async function bulk(
    ids: readonly string[],
    start: (
      valid: string[],
    ) => Promise<{ run: Run; problems: { index: number; code: ErrorCode; message: string }[] }>,
    fieldOf: (code: ErrorCode) => string = () => 'ids',
  ): Promise<RunActionResult> {
    const errors: UserErrorShape[] = [];
    const valid: { id: string; index: number }[] = [];
    ids.forEach((id, index) => {
      if (UUID.test(id)) valid.push({ id, index });
      else errors.push(unknownId(index));
    });
    if (valid.length === 0) return { run: null, errors };
    let started: Awaited<ReturnType<typeof start>>;
    try {
      started = await start(valid.map((v) => v.id));
    } catch (error) {
      return { run: null, errors: [...errors, userError(error, fieldOf)] };
    }
    for (const p of started.problems) {
      const index = valid[p.index]?.index ?? p.index;
      errors.push({ field: ['ids', String(index)], code: p.code, message: p.message });
    }
    errors.sort((a, b) => Number(a.field?.[1]) - Number(b.field?.[1]));
    return { run: await record(started.run), errors };
  }

  return {
    // SPEC-Q-297: the WP-309 run function refuses poll runs today; its error is passed through.
    runRoute: (routeId) =>
      single(
        () => runs.runRoute(tenant(), routeId, actor),
        () => 'routeId',
      ),

    async submitInbound(channelId, uploadKey) {
      let body: Readable;
      try {
        body = await adapters.blobs.get(uploadKey);
      } catch (error) {
        if (isSpurError(error) && error.code === 'NOT_FOUND') {
          return {
            run: null,
            errors: [
              {
                field: ['uploadKey'],
                code: 'NOT_FOUND',
                message: 'Nothing was uploaded to this key',
              },
            ],
          };
        }
        throw error;
      }
      // SPEC-Q-297: the BlobStore port cannot read the filename the upload was signed with, so
      // the file is named by its upload id.
      const file: IncomingFile = {
        remoteId: uploadKey,
        name: uploadKey.slice(uploadKey.lastIndexOf('/') + 1),
        open: async () => body,
      };
      try {
        return await single(
          () => runs.submitInbound(tenant(), { channelId, file }, actor),
          (code) => (code === 'NOT_FOUND' || code === 'CONFIG_INVALID' ? 'channelId' : 'uploadKey'),
        );
      } finally {
        body.destroy();
      }
    },

    retryArtifacts: (ids) => bulk(ids, (valid) => runs.retryArtifacts(tenant(), valid, actor)),
    reprocessArtifacts: (ids) => bulk(ids, (valid) => runs.reprocessFiles(tenant(), valid, actor)),
    resendArtifacts: (ids, channelId) =>
      bulk(
        ids,
        (valid) => runs.resendFiles(tenant(), valid, channelId ?? undefined, actor),
        () => 'channelId',
      ),

    async discardArtifacts(ids, reason): Promise<DiscardResult> {
      const errors: UserErrorShape[] = [];
      const discardedIds: string[] = [];
      const touchedRuns = new Set<string>();
      const seen = new Set<string>();
      for (const [index, id] of ids.entries()) {
        if (seen.has(id)) continue;
        seen.add(id);
        const a = UUID.test(id) ? await tracking.getArtifact(tenant(), id) : null;
        if (a === null) {
          errors.push(unknownId(index));
          continue;
        }
        if (a.status !== 'queued' && a.status !== 'error') {
          errors.push({
            field: ['ids', String(index)],
            code: 'ILLEGAL_TRANSITION',
            message: DISCARD_REFUSED,
          });
          continue;
        }
        try {
          // Section 8 status table: operator discard, conditional on the version read.
          await tracking.transitionStatus(tenant(), id, {
            from: a.status,
            to: 'discarded',
            expectVersion: a.version,
          });
        } catch (error) {
          const e = userError(error, () => 'ids');
          errors.push({ ...e, field: ['ids', String(index)] });
          continue;
        }
        await tracking.appendEvents(tenant(), id, [
          {
            at: clock.now().toISOString(),
            level: 'info',
            code: DISCARDED_EVENT_CODE,
            message: 'Discarded by an operator',
            data: { reason, actor, from: a.status },
          },
        ]);
        discardedIds.push(id);
        touchedRuns.add(a.runId);
      }
      // A discard can end the last piece of work of a run (CR-031).
      for (const runId of touchedRuns) await checkRun(deps, tenant(), runId);
      return { affected: discardedIds.length, discardedIds, errors };
    },
  };
}
