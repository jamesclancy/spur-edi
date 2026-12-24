import { canTransition, newId, type RunTrigger } from '@spur/domain';
import { builder, type SpurContext } from '../builder.ts';
import type { ArtifactEventRec, ArtifactRec, RunRec } from '../records.ts';
import {
  type ArtifactListFilter,
  loadAll,
  loadOrNull,
  type RunListArgs,
} from '../sources/index.ts';
import { Channel } from './channels.ts';
import {
  AckStateEnum,
  ArtifactKindEnum,
  ArtifactStageEnum,
  ArtifactStatusEnum,
  connectionOf,
  DirectionEnum,
  EditypeEnum,
  keysetPage,
  loadOrThrow,
  mustGet,
  notFound,
  pageArgs,
  payloadOf,
  RunTriggerEnum,
  UserError,
  type UserErrorShape,
  vocabEnum,
} from './common.ts';
import { ArtifactError } from './issues.ts';
import { MappingVersion } from './mappings.ts';
import { Partner } from './partners.ts';
import { Route } from './routes.ts';

const RunStatusEnum = vocabEnum('RunStatus', ['running', 'ok', 'error']);
const EventLevelEnum = vocabEnum('EventLevel', ['info', 'warn', 'error']);

const RunCounts = builder.objectRef<RunRec['counts']>('RunCounts').implement({
  fields: (t) => ({
    pending: t.exposeInt('pending'),
    ok: t.exposeInt('ok'),
    error: t.exposeInt('error'),
  }),
});

export const Run = builder.objectRef<RunRec>('Run').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    trigger: t.expose('trigger', { type: RunTriggerEnum }),
    status: t.expose('status', { type: RunStatusEnum }),
    route: t.field({
      type: Route,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.route, r.routeId),
    }),
    startedAt: t.expose('startedAt', { type: 'DateTime' }),
    endedAt: t.expose('endedAt', { type: 'DateTime', nullable: true }),
    counts: t.expose('counts', { type: RunCounts }),
  }),
});

const ArtifactEvent = builder.objectRef<ArtifactEventRec>('ArtifactEvent').implement({
  fields: (t) => ({
    at: t.expose('at', { type: 'DateTime' }),
    level: t.expose('level', { type: EventLevelEnum }),
    code: t.exposeString('code', { nullable: true }),
    message: t.exposeString('message'),
    data: t.expose('data', { type: 'JSON', nullable: true }),
  }),
});

/** REQ-API-005: payload download URLs are valid for 5 minutes. */
export const DOWNLOAD_TTL_SECONDS = 300;
/** Most nodes `trace` returns unless the runs source sets its own cap. */
export const DEFAULT_TRACE_NODE_CAP = 500;

const Artifact = builder.objectRef<ArtifactRec>('Artifact');
Artifact.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    kind: t.expose('kind', { type: ArtifactKindEnum }),
    direction: t.expose('direction', { type: DirectionEnum }),
    stage: t.expose('stage', { type: ArtifactStageEnum }),
    status: t.expose('status', { type: ArtifactStatusEnum }),
    editype: t.expose('editype', { type: EditypeEnum, nullable: true }),
    messageType: t.exposeString('messageType', { nullable: true }),
    fromPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (a, _, ctx) => loadOrNull(ctx.loaders.partner, a.fromPartnerId),
    }),
    toPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (a, _, ctx) => loadOrNull(ctx.loaders.partner, a.toPartnerId),
    }),
    businessRef: t.exposeString('businessRef', { nullable: true }),
    controlRef: t.exposeString('controlRef', { nullable: true }),
    test: t.exposeBoolean('test'),
    filename: t.exposeString('filename', { nullable: true }),
    byteSize: t.exposeInt('byteSize', { nullable: true }),
    route: t.field({
      type: Route,
      nullable: true,
      resolve: (a, _, ctx) => loadOrNull(ctx.loaders.route, a.routeId),
    }),
    channel: t.field({
      type: Channel,
      nullable: true,
      resolve: (a, _, ctx) => loadOrNull(ctx.loaders.channel, a.channelId),
    }),
    run: t.field({
      type: Run,
      resolve: (a, _, ctx) => loadOrThrow(ctx.loaders.run, a.runId, 'Run'),
    }),
    mappingVersion: t.field({
      type: MappingVersion,
      nullable: true,
      resolve: (a, _, ctx) => loadOrNull(ctx.loaders.mappingVersion, a.mappingVersionId),
    }),
    error: t.expose('error', { type: ArtifactError, nullable: true }),
    ackState: t.expose('ackState', { type: AckStateEnum }),
    ackDueAt: t.expose('ackDueAt', { type: 'DateTime', nullable: true }),
    // REQ-TRK-005: lineage and events read the tracking store.
    parents: t.field({
      type: [Artifact],
      resolve: (a, _, ctx) => loadAll(ctx.loaders.artifact, a.parentIds),
    }),
    children: t.field({
      type: [Artifact],
      resolve: (a, _, ctx) => ctx.loaders.childrenOf.load(a.id),
    }),
    events: t.field({
      type: [ArtifactEvent],
      resolve: (a, _, ctx) => ctx.sources.runs.eventsOf(a.id),
    }),
    downloadUrl: t.string({
      authScopes: { operator: true },
      description: 'Presigned for 5 minutes; every call is audited (REQ-API-005).',
      resolve: async (a, _, ctx) => {
        const url = await ctx.sources.runs.downloadUrl(a.id, DOWNLOAD_TTL_SECONDS);
        if (url === null) throw notFound('Artifact payload', a.id);
        // REQ-SEC-008: every payload download is audited (no payload content).
        await ctx.audit.record({
          action: 'artifact.download',
          entityType: 'artifact',
          entityId: a.id,
          before: null,
          after: { kind: a.kind, direction: a.direction, ttlSeconds: DOWNLOAD_TTL_SECONDS },
        });
        return url;
      },
    }),
    tree: t.field({
      authScopes: { operator: true },
      type: 'JSON',
      nullable: true,
      // One ranged read of the chunk object (REQ-BLOB-005).
      description: 'Documents only.',
      resolve: (a, _, ctx) => (a.kind === 'document' ? ctx.sources.runs.tree(a.id) : null),
    }),
    createdAt: t.expose('createdAt', { type: 'DateTime' }),
    updatedAt: t.expose('updatedAt', { type: 'DateTime' }),
  }),
});

const ArtifactFilter = builder.inputType('ArtifactFilter', {
  fields: (t) => ({
    kind: t.field({ type: ArtifactKindEnum }),
    direction: t.field({ type: DirectionEnum }),
    stage: t.field({ type: [ArtifactStageEnum] }),
    status: t.field({ type: [ArtifactStatusEnum] }),
    partnerId: t.id(),
    routeId: t.id(),
    channelId: t.id(),
    messageType: t.string(),
    businessRef: t.string(),
    controlRef: t.string(),
    filename: t.string(),
    test: t.boolean(),
    ackState: t.field({ type: [AckStateEnum] }),
    from: t.field({ type: 'DateTime', required: true }),
    to: t.field({ type: 'DateTime', required: true }),
  }),
});

const RunFilter = builder.inputType('RunFilter', {
  fields: (t) => ({
    trigger: t.field({ type: [RunTriggerEnum] }),
    status: t.field({ type: [RunStatusEnum] }),
    routeId: t.id(),
    from: t.field({ type: 'DateTime' }),
    to: t.field({ type: 'DateTime' }),
  }),
});

const TraceEdge = builder.objectRef<{ parentId: string; childId: string }>('TraceEdge').implement({
  fields: (t) => ({ parentId: t.exposeID('parentId'), childId: t.exposeID('childId') }),
});

const Trace = builder.objectRef<{ root: ArtifactRec; nodes: ArtifactRec[] }>('Trace').implement({
  fields: (t) => ({
    root: t.expose('root', { type: Artifact }),
    nodes: t.expose('nodes', { type: [Artifact] }),
    edges: t.field({
      type: [TraceEdge],
      resolve: ({ nodes }) => {
        const ids = new Set(nodes.map((n) => n.id));
        return nodes.flatMap((n) =>
          n.parentIds.filter((p) => ids.has(p)).map((parentId) => ({ parentId, childId: n.id })),
        );
      },
    }),
  }),
});

export const RunPayload = payloadOf('RunPayload', 'run', Run);
const BulkPayload = builder
  .objectRef<{ affected: number; errors: UserErrorShape[] }>('BulkPayload')
  .implement({
    fields: (t) => ({
      affected: t.exposeInt('affected'),
      errors: t.expose('errors', { type: [UserError] }),
    }),
  });

/** Records a new running Run; the stub never advances it (REQ-API-009). */
export function startRun(
  ctx: SpurContext,
  trigger: RunTrigger,
  routeId: string | null,
  pending = 0,
) {
  const run: RunRec = {
    id: newId(ctx.clock),
    trigger,
    status: 'running',
    routeId,
    startedAt: ctx.clock.now().toISOString(),
    endedAt: null,
    counts: { pending, ok: 0, error: 0 },
  };
  ctx.data.runs.unshift(run);
  return { run, errors: [] };
}

/**
 * A mock run started by `runRoute` stays `RUNNING` for this many `run(id)` reads and finishes
 * `OK` on the last one, so clients can watch a run end without a real engine (REQ-API-009).
 */
export const MOCK_RUN_READS = 3;
const readsLeft = new WeakMap<RunRec, number>();

/** Counts one `run(id)` read of a run started by `runRoute`, finishing it on the last read. */
function advanceMockRun(ctx: SpurContext, run: RunRec | null): RunRec | null {
  const left = run ? readsLeft.get(run) : undefined;
  if (!run || left === undefined) return run;
  if (left > 1) {
    readsLeft.set(run, left - 1);
    return run;
  }
  readsLeft.delete(run);
  run.status = 'ok';
  run.endedAt = ctx.clock.now().toISOString();
  run.counts = { pending: 0, ok: run.counts.ok + run.counts.pending, error: run.counts.error };
  return run;
}

const iso = (value: string) => new Date(value).toISOString();
const defined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

/**
 * The lineage of an artifact from the tracking store (REQ-TRK-005): up through the first parent
 * to the root inbound file, then breadth-first through the children. At most `cap` nodes; a
 * larger lineage is cut there and the cut is logged.
 */
async function traceFrom(ctx: SpurContext, start: ArtifactRec, cap: number) {
  let root = start;
  const above = new Set([start.id]);
  for (let id = root.parentIds[0]; id !== undefined && above.size <= cap; id = root.parentIds[0]) {
    if (above.has(id)) break;
    above.add(id);
    const parent = await ctx.loaders.artifact.load(id);
    if (parent === null) break;
    root = parent;
  }
  const nodes = new Map<string, ArtifactRec>([[root.id, root]]);
  let level = [root];
  let truncated = false;
  while (level.length > 0 && !truncated) {
    const children = await ctx.loaders.childrenOf.loadMany(level.map((n) => n.id));
    const next: ArtifactRec[] = [];
    for (const list of children) {
      if (list instanceof Error) throw list;
      for (const child of list) {
        if (nodes.has(child.id)) continue;
        if (nodes.size >= cap) {
          truncated = true;
          break;
        }
        nodes.set(child.id, child);
        next.push(child);
      }
    }
    level = next;
  }
  if (truncated) ctx.log.warn('trace truncated', { nodes: nodes.size, cap });
  return { root, nodes: [...nodes.values()] };
}

builder.queryFields((t) => ({
  artifacts: t.field({
    type: connectionOf(Artifact),
    // Chunk files are left out (Q-259, CR-033); the trace shows them.
    description: 'Reads the search index (REQ-API-011).',
    args: { filter: t.arg({ type: ArtifactFilter, required: true }), ...pageArgs() },
    resolve: (_, { filter: f, ...args }, ctx) => {
      const filter: ArtifactListFilter = {
        kind: defined(f.kind),
        direction: defined(f.direction),
        stage: defined(f.stage),
        status: defined(f.status),
        partnerId: defined(f.partnerId),
        routeId: defined(f.routeId),
        channelId: defined(f.channelId),
        messageType: defined(f.messageType),
        businessRef: defined(f.businessRef),
        controlRef: defined(f.controlRef),
        filename: defined(f.filename),
        test: defined(f.test),
        ackState: defined(f.ackState),
        from: iso(f.from),
        to: iso(f.to),
      };
      for (const key of Object.keys(filter) as (keyof ArtifactListFilter)[]) {
        if (filter[key] === undefined) delete filter[key];
      }
      return keysetPage(args, (after, limit) =>
        ctx.sources.runs.searchArtifacts(filter, limit, after),
      );
    },
  }),
  artifact: t.field({
    type: Artifact,
    nullable: true,
    description: 'Reads the tracking store (REQ-API-011).',
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => ctx.loaders.artifact.load(id),
  }),
  trace: t.field({
    type: Trace,
    // The root inbound file and its descendants, breadth-first, at most the source's
    // `traceNodeCap` (default DEFAULT_TRACE_NODE_CAP) nodes; a larger lineage is cut and logged.
    description: 'The lineage of an artifact from the tracking store (REQ-API-011).',
    args: { artifactId: t.arg.id({ required: true }) },
    resolve: async (_, { artifactId }, ctx) => {
      const start = await loadOrThrow(ctx.loaders.artifact, artifactId, 'Artifact');
      return traceFrom(ctx, start, ctx.sources.runs.traceNodeCap ?? DEFAULT_TRACE_NODE_CAP);
    },
  }),
  runs: t.field({
    type: connectionOf(Run),
    // Newest first, from the tracking store (CR-033).
    args: { filter: t.arg({ type: RunFilter }), ...pageArgs() },
    resolve: (_, { filter: f, ...args }, ctx) => {
      const filter: RunListArgs = {};
      if (f?.trigger != null) filter.trigger = f.trigger;
      if (f?.status != null) filter.status = f.status;
      if (f?.routeId != null) filter.routeId = f.routeId;
      if (f?.from != null) filter.from = iso(f.from);
      if (f?.to != null) filter.to = iso(f.to);
      return keysetPage(args, (after, limit) => ctx.sources.runs.listRuns(filter, limit, after));
    },
  }),
  run: t.field({
    type: Run,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => advanceMockRun(ctx, await ctx.loaders.run.load(id)),
  }),
}));

const artifactsFor = (ctx: SpurContext, ids: readonly string[]) =>
  ids.map((id) => mustGet(ctx.data.artifacts, id, 'Artifact'));

builder.mutationFields((t) => ({
  runRoute: t.field({
    authScopes: { operator: true },
    type: RunPayload,
    args: { routeId: t.arg.id({ required: true }) },
    resolve: (_, { routeId }, ctx) => {
      const route = mustGet(ctx.data.routes, routeId, 'Route');
      const started = startRun(ctx, 'manual', routeId, Math.max(1, route.inbound.length));
      readsLeft.set(started.run, MOCK_RUN_READS);
      return started;
    },
  }),
  retryArtifacts: t.field({
    authScopes: { operator: true },
    type: RunPayload,
    args: { ids: t.arg.idList({ required: true }) },
    resolve: (_, { ids }, ctx) => startRun(ctx, 'retry', null, artifactsFor(ctx, ids).length),
  }),
  reprocessArtifacts: t.field({
    authScopes: { operator: true },
    type: RunPayload,
    args: { ids: t.arg.idList({ required: true }) },
    resolve: (_, { ids }, ctx) => startRun(ctx, 'reprocess', null, artifactsFor(ctx, ids).length),
  }),
  resendArtifacts: t.field({
    authScopes: { operator: true },
    type: RunPayload,
    args: { ids: t.arg.idList({ required: true }), channelId: t.arg.id() },
    resolve: (_, { ids, channelId }, ctx) => {
      if (channelId) mustGet(ctx.data.channels, channelId, 'Channel');
      return startRun(ctx, 'resend', null, artifactsFor(ctx, ids).length);
    },
  }),
  discardArtifacts: t.field({
    authScopes: { operator: true },
    type: BulkPayload,
    args: { ids: t.arg.idList({ required: true }), reason: t.arg.string({ required: true }) },
    resolve: (_, { ids, reason }, ctx) => {
      if (reason.trim() === '') {
        return {
          affected: 0,
          errors: [{ field: ['reason'], code: 'CONFIG_INVALID', message: 'Must not be empty' }],
        };
      }
      const artifacts = artifactsFor(ctx, ids).filter((a) => canTransition(a.status, 'discarded'));
      for (const a of artifacts) a.status = 'discarded';
      return { affected: artifacts.length, errors: [] };
    },
  }),
}));
