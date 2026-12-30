import { type ClockLike, newId, type RunTrigger } from '@spur/domain';
import type { ArtifactRec, MockArtifactRec, RunRec, TenantData } from '../records.ts';
import type { UserErrorShape } from '../schema/common.ts';
import {
  type ActionsSource,
  type ArtifactListFilter,
  type CursorPage,
  DISCARD_REFUSED,
  DISCARDED_EVENT_CODE,
  type RunActionResult,
  type RunsSource,
  type StatsPointShape,
  type StatsSource,
} from './index.ts';

// The WP-504 areas over the mock world (`pnpm api:mock`, unit tests). Cursors are offsets.

const pick = <T extends { id: string }>(rows: readonly T[], ids: readonly string[]) =>
  ids.map((id) => rows.find((r) => r.id === id) ?? null);

/** The tracking-store view of a mock artifact: without its events and tree. */
function plain(a: MockArtifactRec): ArtifactRec {
  const { events: _events, tree: _tree, ...rest } = a;
  return rest;
}

function slice<T>(rows: readonly T[], first: number, after: string | null): CursorPage<T> {
  const parsed = after === null ? 0 : Number(after);
  const offset = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  const items = rows.slice(offset, offset + first);
  const end = offset + items.length;
  return { items, endCursor: String(end), hasNextPage: end < rows.length };
}

const lower = (v: string | null) => v?.toLowerCase() ?? '';
/** Case-insensitive exact or prefix match (Q-011). */
const prefixMatch = (value: string | null, wanted: string | undefined) =>
  wanted === undefined || lower(value).startsWith(wanted.toLowerCase());

const isChunk = (a: ArtifactRec) =>
  a.kind === 'file' && a.direction === 'in' && a.parentIds.length > 0;

/** REQ-SEC-015: the sender or receiver is in `partnerIds`; no list is the whole tenant. */
const inScope = (a: ArtifactRec, partnerIds: readonly string[] | undefined) =>
  partnerIds === undefined ||
  [a.fromPartnerId, a.toPartnerId].some((p) => p !== null && partnerIds.includes(p));

function matches(a: ArtifactRec, f: ArtifactListFilter): boolean {
  return (
    !isChunk(a) &&
    a.createdAt >= f.from &&
    a.createdAt < f.to &&
    (f.kind === undefined || a.kind === f.kind) &&
    (f.direction === undefined || a.direction === f.direction) &&
    (f.stage === undefined || f.stage.includes(a.stage)) &&
    (f.status === undefined || f.status.includes(a.status)) &&
    (f.ackState === undefined || f.ackState.includes(a.ackState)) &&
    (f.partnerId === undefined || [a.fromPartnerId, a.toPartnerId].includes(f.partnerId)) &&
    inScope(a, f.partnerIds) &&
    (f.routeId === undefined || a.routeId === f.routeId) &&
    (f.channelId === undefined || a.channelId === f.channelId) &&
    (f.messageType === undefined || a.messageType === f.messageType) &&
    (f.test === undefined || a.test === f.test) &&
    prefixMatch(a.businessRef, f.businessRef) &&
    prefixMatch(a.controlRef, f.controlRef) &&
    prefixMatch(a.filename, f.filename)
  );
}

export function mockRunsSource(data: () => TenantData, clock: ClockLike): RunsSource {
  const artifacts = () => data().artifacts;
  return {
    getRuns: async (ids) => pick(data().runs, ids),
    async listRuns(f, first, after) {
      const rows = data().runs.filter(
        (r: RunRec) =>
          (f.trigger === undefined || f.trigger.includes(r.trigger)) &&
          (f.status === undefined || f.status.includes(r.status)) &&
          (f.routeId === undefined || r.routeId === f.routeId) &&
          (f.from === undefined || r.startedAt >= f.from) &&
          (f.to === undefined || r.startedAt < f.to),
      );
      return slice(rows, first, after);
    },
    getArtifacts: async (ids) => pick(artifacts(), ids).map((a) => (a ? plain(a) : null)),
    childrenOf: async (ids) =>
      ids.map((id) =>
        artifacts()
          .filter((c) => c.parentIds.includes(id))
          .map(plain),
      ),
    async searchArtifacts(f, first, after) {
      return slice(
        artifacts()
          .filter((a) => matches(a, f))
          .map(plain),
        first,
        after,
      );
    },
    eventsOf: async (id) => artifacts().find((a) => a.id === id)?.events ?? [],
    tree: async (id) => artifacts().find((a) => a.id === id)?.tree ?? null,
    async downloadUrl(id, ttlSeconds) {
      if (!artifacts().some((a) => a.id === id)) return null;
      const expires = new Date(clock.now().getTime() + ttlSeconds * 1000).toISOString();
      return `https://payloads.mock.invalid/artifacts/${id}?expires=${expires}`;
    },
  };
}

const BUCKET_MS = { hour: 3_600_000, day: 86_400_000 } as const;

export function mockStatsSource(data: () => TenantData): StatsSource {
  return {
    async read({ from, to, bucket, partnerIds }) {
      const step = BUCKET_MS[bucket];
      const points = new Map<number, StatsPointShape>();
      const codes = new Map<string, number>();
      for (const a of data().artifacts) {
        if (a.createdAt < from || a.createdAt >= to || !inScope(a, partnerIds)) continue;
        if (a.error) codes.set(a.error.code, (codes.get(a.error.code) ?? 0) + 1);
        const start = Math.floor(Date.parse(a.createdAt) / step) * step;
        const p = points.get(start) ?? {
          at: new Date(start).toISOString(),
          filesReceived: 0,
          documents: 0,
          filesSent: 0,
          errors: 0,
          ackOverdue: 0,
        };
        if (a.kind === 'file' && a.direction === 'in' && !isChunk(a)) p.filesReceived += 1;
        if (a.kind === 'document') p.documents += 1;
        if (a.kind === 'file' && a.direction === 'out' && a.stage === 'sent') p.filesSent += 1;
        if (a.status === 'error') p.errors += 1;
        if (a.ackState === 'overdue') p.ackOverdue += 1;
        points.set(start, p);
      }
      return {
        points: [...points.entries()].sort((x, y) => x[0] - y[0]).map(([, p]) => p),
        errorsByCode: [...codes].map(([key, count]) => ({ key, count })),
      };
    },
  };
}

/**
 * A mock run started by `runRoute` stays `RUNNING` for this many `run(id)` reads and finishes
 * `OK` on the last one, so clients can watch a run end without a real engine (REQ-API-009).
 */
export const MOCK_RUN_READS = 3;
/** `run(id)` reads left before a mock `runRoute` run finishes. */
export const mockRunReads = new WeakMap<RunRec, number>();

const idError = (index: number, code: string, message: string): UserErrorShape => ({
  field: ['ids', String(index)],
  code,
  message,
});

/**
 * The WP-504b actions over the mock world. Runs are recorded `running` and never advance, except
 * a `runRoute` run, which finishes after MOCK_RUN_READS reads. Unknown ids are user errors.
 */
export function mockActionsSource(data: () => TenantData, clock: ClockLike): ActionsSource {
  const startRun = (trigger: RunTrigger, routeId: string | null, pending: number): RunRec => {
    const run: RunRec = {
      id: newId(clock),
      trigger,
      status: 'running',
      routeId,
      startedAt: clock.now().toISOString(),
      endedAt: null,
      counts: { pending, ok: 0, error: 0 },
    };
    data().runs.unshift(run);
    return run;
  };
  /** One run over the ids that exist; an unknown id is a NOT_FOUND user error. */
  const bulk = (trigger: RunTrigger, ids: readonly string[]): RunActionResult => {
    const errors: UserErrorShape[] = [];
    let found = 0;
    ids.forEach((id, index) => {
      if (data().artifacts.some((a) => a.id === id)) found += 1;
      else errors.push(idError(index, 'NOT_FOUND', 'No artifact has this id'));
    });
    return { run: startRun(trigger, null, found), errors };
  };
  return {
    async runRoute(routeId) {
      const route = data().routes.find((r) => r.id === routeId);
      if (route === undefined) {
        return {
          run: null,
          errors: [{ field: ['routeId'], code: 'NOT_FOUND', message: 'No route has this id' }],
        };
      }
      const run = startRun('manual', routeId, Math.max(1, route.inbound.length));
      mockRunReads.set(run, MOCK_RUN_READS);
      return { run, errors: [] };
    },
    async submitInbound(channelId) {
      const channel = data().channels.find((c) => c.id === channelId);
      if (channel === undefined || channel.direction !== 'in') {
        return {
          run: null,
          errors: [
            { field: ['channelId'], code: 'CONFIG_INVALID', message: 'Not an inbound channel' },
          ],
        };
      }
      return { run: startRun('manual', null, 1), errors: [] };
    },
    retryArtifacts: async (ids) => bulk('retry', ids),
    reprocessArtifacts: async (ids) => bulk('reprocess', ids),
    async resendArtifacts(ids, channelId) {
      if (channelId !== null && !data().channels.some((c) => c.id === channelId)) {
        return {
          run: null,
          errors: [{ field: ['channelId'], code: 'NOT_FOUND', message: 'No channel has this id' }],
        };
      }
      return bulk('resend', ids);
    },
    async discardArtifacts(ids, reason) {
      const errors: UserErrorShape[] = [];
      const discardedIds: string[] = [];
      const at = clock.now().toISOString();
      ids.forEach((id, index) => {
        const a: MockArtifactRec | undefined = data().artifacts.find((x) => x.id === id);
        if (a === undefined) {
          errors.push(idError(index, 'NOT_FOUND', 'No artifact has this id'));
        } else if (discardedIds.includes(id)) {
          // Listed twice: discarded once.
        } else if (a.status !== 'queued' && a.status !== 'error') {
          errors.push(idError(index, 'ILLEGAL_TRANSITION', DISCARD_REFUSED));
        } else {
          a.status = 'discarded';
          a.updatedAt = at;
          a.events.push({
            at,
            level: 'info',
            code: DISCARDED_EVENT_CODE,
            message: 'Discarded by an operator',
            data: { reason },
          });
          discardedIds.push(id);
        }
      });
      return { affected: discardedIds.length, discardedIds, errors };
    },
  };
}
