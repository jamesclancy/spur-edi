import { ERROR_CATALOGUE, isErrorCode, isSpurError } from '@spur/domain';
import { readCdxRecord } from '@spur/engine';
import {
  type ArtifactEventRec,
  type ArtifactRec,
  apiError,
  type CursorPage,
  forbidden,
  type RunRec,
  type RunsSource,
  type StatsPointShape,
  type StatsSource,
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

/**
 * Artifacts and runs of one request's tenant (WP-504): lists from the search index, everything
 * else from the tracking store (REQ-API-011, REQ-TRK-005). The tenant id comes from the
 * principal only and is passed to every store call (REQ-SEC-001, REQ-SRCH-002).
 */
export function trackingRunsSource(deps: MonitoringDeps, tenantId: string | null): RunsSource {
  const tenant = tenantOf(tenantId);
  const { tracking } = deps;
  const runRecord = async (run: Run): Promise<RunRec> => ({
    id: run.id,
    trigger: run.trigger,
    status: run.status,
    routeId: run.routeId ?? null,
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? null,
    counts: await tracking.getRunCounts(tenant(), run.id),
  });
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
    async read({ from, to, bucket }) {
      const result = await searchInput(() => search.aggregate(tenant(), { from, to, bucket }));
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
