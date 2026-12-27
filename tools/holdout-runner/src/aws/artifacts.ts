import type { Clock } from '@spur/ports';
import { z } from 'zod';
import { ARTIFACT, ARTIFACT_IDS, TRACE } from '../documents.ts';
import type { ApiClient } from '../local/api.ts';
import type { WorkerArtifact } from '../local/target.ts';
import type { EventView } from '../target.ts';

// Artifact reads on the `aws` target (WP-608d AC3), through the API only (REQ-API-011): the
// search index (`artifacts`) finds the tenant's artifacts, `trace` walks each one's lineage in
// the tracking store, and `artifact` reads each again from the tracking store. So states are
// current and artifacts the index has not caught up with are still seen, as the local target
// reads them through the worker's stores (Q-287 point 6).

const DAY_MS = 86_400_000;

const idsSchema = z.object({
  artifacts: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
    edges: z.array(z.object({ node: z.object({ id: z.string() }) })),
  }),
});

const lower = z.string().transform((v) => v.toLowerCase());
const optional = z
  .string()
  .nullish()
  .transform((v) => v ?? undefined);

const artifactSchema = z.object({
  artifact: z
    .object({
      id: z.string(),
      kind: z.enum(['FILE', 'DOCUMENT']).transform((v) => v.toLowerCase() as 'file' | 'document'),
      direction: z.enum(['IN', 'OUT']).transform((v) => v.toLowerCase() as 'in' | 'out'),
      stage: lower,
      status: lower,
      ackState: lower,
      ackDueAt: optional,
      filename: optional,
      messageType: optional,
      businessRef: optional,
      controlRef: optional,
      channel: z.object({ id: z.string() }).nullish(),
      error: z.object({ code: z.string(), tenantCode: optional }).nullish(),
      events: z.array(z.object({ level: lower, code: optional, data: z.unknown() })).optional(),
    })
    .nullable(),
});

const traceSchema = z.object({ trace: z.object({ nodes: z.array(z.object({ id: z.string() })) }) });

/** A data value as a string, for glob matching only (WP-314h); never printed. */
function dataValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? '';
}

function eventView(e: { level: string; code?: string | undefined; data: unknown }): EventView {
  const data = e.data !== null && typeof e.data === 'object' ? e.data : {};
  return {
    level: e.level,
    ...(e.code === undefined ? {} : { code: e.code }),
    data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, dataValue(v)])),
  };
}

/**
 * The tenant's artifacts through the API with the tenant's key, created since one day before
 * `startedAtMs` (the search window, as the local reader's `artifactWindow`).
 */
export function apiArtifacts(
  api: ApiClient,
  clock: Clock,
  startedAtMs: number,
): (options?: { events?: boolean }) => Promise<WorkerArtifact[]> {
  return async (options) => {
    const filter = {
      from: new Date(startedAtMs - DAY_MS).toISOString(),
      to: new Date(clock.now().getTime() + DAY_MS).toISOString(),
    };
    const indexed: string[] = [];
    let after: string | undefined;
    do {
      const { artifacts } = await api.request(ARTIFACT_IDS, { filter, after }, idsSchema);
      indexed.push(...artifacts.edges.map((e) => e.node.id));
      after = artifacts.pageInfo.hasNextPage
        ? (artifacts.pageInfo.endCursor ?? undefined)
        : undefined;
    } while (after !== undefined);

    // Each artifact is read from the tracking store first: one the index still lists but the
    // store no longer has is skipped. A trace covers its artifact's whole lineage, so one is
    // asked only for an indexed artifact no earlier trace covered. A failed read or trace (auth,
    // throttling) fails the read, so it is never mistaken for an artifact without children.
    const read = async (id: string) =>
      (await api.request(ARTIFACT, { id, events: options?.events === true }, artifactSchema))
        .artifact;
    const found = new Map<string, z.infer<typeof artifactSchema>['artifact']>();
    const traced = new Set<string>();
    const queue = [...new Set(indexed)];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i] as string;
      if (found.has(id)) continue;
      found.set(id, await read(id));
      if (found.get(id) === null || traced.has(id)) continue;
      const { trace } = await api.request(TRACE, { id }, traceSchema);
      for (const node of trace.nodes) {
        traced.add(node.id);
        if (!queue.includes(node.id)) queue.push(node.id);
      }
    }
    const out: WorkerArtifact[] = [];
    for (const a of found.values()) {
      if (a === null) continue;
      out.push({
        id: a.id,
        kind: a.kind,
        direction: a.direction,
        stage: a.stage as WorkerArtifact['stage'],
        status: a.status as WorkerArtifact['status'],
        ackState: a.ackState as WorkerArtifact['ackState'],
        ackDueAt: a.ackDueAt,
        filename: a.filename,
        messageType: a.messageType,
        businessRef: a.businessRef,
        controlRef: a.controlRef,
        channelId: a.channel?.id,
        error: a.error ?? undefined,
        ...(a.events === undefined ? {} : { events: a.events.map(eventView) }),
      });
    }
    return out;
  };
}
