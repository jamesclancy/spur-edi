import { canTransition, newId, type RunTrigger } from '@spur/domain';
import { builder, type SpurContext } from '../builder.ts';
import type { ArtifactEventRec, ArtifactRec, RunRec } from '../records.ts';
import { loadOrNull } from '../sources/index.ts';
import { Channel } from './channels.ts';
import {
  AckStateEnum,
  ArtifactKindEnum,
  ArtifactStageEnum,
  ArtifactStatusEnum,
  byId,
  connectionOf,
  DirectionEnum,
  EditypeEnum,
  loadOrThrow,
  mustGet,
  page,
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

/** A presigned download URL valid for 5 minutes (REQ-API-005). The stub points nowhere. */
export function presign(ctx: SpurContext, key: string): { url: string; expiresAt: string } {
  const expiresAt = new Date(ctx.clock.now().getTime() + 5 * 60_000).toISOString();
  return { url: `https://payloads.mock.invalid/${key}?expires=${expiresAt}`, expiresAt };
}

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
    parents: t.field({
      type: [Artifact],
      resolve: (a, _, ctx) => ctx.data.artifacts.filter((p) => a.parentIds.includes(p.id)),
    }),
    children: t.field({
      type: [Artifact],
      resolve: (a, _, ctx) => ctx.data.artifacts.filter((c) => c.parentIds.includes(a.id)),
    }),
    events: t.expose('events', { type: [ArtifactEvent] }),
    downloadUrl: t.string({
      authScopes: { operator: true },
      description: 'Presigned for 5 minutes; every call is audited (REQ-API-005).',
      resolve: (a, _, ctx) => presign(ctx, `artifacts/${a.id}`).url,
    }),
    tree: t.expose('tree', {
      authScopes: { operator: true },
      type: 'JSON',
      nullable: true,
      description: 'Documents only.',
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

const lower = (v: string | null) => v?.toLowerCase() ?? '';
/** Case-insensitive exact or prefix match (Q-011). */
const prefixMatch = (value: string | null, wanted: string | null | undefined) =>
  wanted == null || lower(value).startsWith(wanted.toLowerCase());

/** Every artifact reachable from the root through parents and children. */
function lineage(all: ArtifactRec[], root: ArtifactRec): ArtifactRec[] {
  const seen = new Map<string, ArtifactRec>([[root.id, root]]);
  const queue = [root];
  for (let a = queue.shift(); a !== undefined; a = queue.shift()) {
    const current = a;
    const related = all.filter(
      (x) => current.parentIds.includes(x.id) || x.parentIds.includes(current.id),
    );
    for (const r of related) {
      if (!seen.has(r.id)) {
        seen.set(r.id, r);
        queue.push(r);
      }
    }
  }
  return [...seen.values()];
}

builder.queryFields((t) => ({
  artifacts: t.field({
    type: connectionOf(Artifact),
    description: 'Reads the search index (REQ-API-011).',
    args: { filter: t.arg({ type: ArtifactFilter, required: true }), ...pageArgs() },
    resolve: (_, { filter: f, ...args }, ctx) => {
      const rows = ctx.data.artifacts.filter(
        (a) =>
          a.createdAt >= f.from &&
          a.createdAt <= f.to &&
          (f.kind == null || a.kind === f.kind) &&
          (f.direction == null || a.direction === f.direction) &&
          (f.stage == null || f.stage.includes(a.stage)) &&
          (f.status == null || f.status.includes(a.status)) &&
          (f.ackState == null || f.ackState.includes(a.ackState)) &&
          (f.partnerId == null || [a.fromPartnerId, a.toPartnerId].includes(f.partnerId)) &&
          (f.routeId == null || a.routeId === f.routeId) &&
          (f.channelId == null || a.channelId === f.channelId) &&
          (f.messageType == null || a.messageType === f.messageType) &&
          (f.test == null || a.test === f.test) &&
          prefixMatch(a.businessRef, f.businessRef) &&
          prefixMatch(a.controlRef, f.controlRef) &&
          prefixMatch(a.filename, f.filename),
      );
      return page(args, rows);
    },
  }),
  artifact: t.field({
    type: Artifact,
    nullable: true,
    description: 'Reads the tracking store (REQ-API-011).',
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => byId(ctx.data.artifacts, id),
  }),
  trace: t.field({
    type: Trace,
    description: 'The lineage of an artifact from the tracking store (REQ-API-011).',
    args: { artifactId: t.arg.id({ required: true }) },
    resolve: (_, { artifactId }, ctx) => {
      const start = mustGet(ctx.data.artifacts, artifactId, 'Artifact');
      const nodes = lineage(ctx.data.artifacts, start);
      const root = nodes.find((n) => n.parentIds.length === 0) ?? start;
      return { root, nodes };
    },
  }),
  runs: t.field({
    type: connectionOf(Run),
    args: { filter: t.arg({ type: RunFilter }), ...pageArgs() },
    resolve: (_, { filter: f, ...args }, ctx) => {
      const rows = ctx.data.runs.filter(
        (r) =>
          (f?.trigger == null || f.trigger.includes(r.trigger)) &&
          (f?.status == null || f.status.includes(r.status)) &&
          (f?.routeId == null || r.routeId === f.routeId) &&
          (f?.from == null || r.startedAt >= f.from) &&
          (f?.to == null || r.startedAt <= f.to),
      );
      return page(args, rows);
    },
  }),
  run: t.field({
    type: Run,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => advanceMockRun(ctx, byId(ctx.data.runs, id)),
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
