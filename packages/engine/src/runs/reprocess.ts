import { idempotentArtifactId } from '@spur/channels';
import { assertTransition, SpurError } from '@spur/domain';
import type { Artifact, TrackingStore } from '@spur/ports';
import { chunkOf } from '../receive/chunk-artifacts.ts';
import { newTraceparent } from '../trace.ts';
import { type BulkRun, bulkRun, discardRoot } from './bulk.ts';
import { actorInput, idInput, parseArgument, type RunContext } from './deps.ts';

/** Code of the event on the file artifact a reprocess starts. */
export const REPROCESSED_EVENT_CODE = 'REPROCESSED';

/** Artifacts read or superseded at the same time. */
const PARALLEL = 25;

/**
 * Restarts received files at parse with the current configuration (section 8 "Reprocess"). Each one
 * starts again as a new file artifact on the same bytes, a child of the old one, so the ids of its
 * documents differ from those of the old branch. The old file and all its descendants become
 * `superseded`. SPEC-Q-279: a file with a descendant that is still at work is refused.
 */
export async function reprocessFiles(
  context: RunContext,
  tenantId: string,
  ids: readonly string[],
  actor: string,
): Promise<BulkRun> {
  const tenant = parseArgument(idInput, tenantId, 'tenant id');
  const by = parseArgument(actorInput, actor, 'actor');
  const { tracking, clock } = context.deps.adapters;
  return bulkRun(context, tenant, 'reprocess', ids, async (file, run) => {
    const { status, filename, channelId, routeId, blob } = file;
    if (!isReceivedFile(file) || chunkOf(file) !== undefined) {
      throw new SpurError('CONFIG_INVALID', 'Only a received file can be reprocessed');
    }
    // An old file may be named again: the branch that replaced it is one of its descendants.
    if (status !== 'superseded') assertTransition(status, 'superseded');
    if (blob === undefined) throw new SpurError('NOT_FOUND', 'The file has no stored bytes');

    const descendants = await descendantsOf(tracking, file);
    if (descendants.some((d) => d.status === 'queued' || d.status === 'processing')) {
      throw new SpurError(
        'CONFLICT',
        'Part of the file is still being processed; wait for it or discard it first',
      );
    }
    // Two reprocesses at the same time compute the same id, and only one of them creates it.
    const earlier = descendants.filter(
      (d) => d.parentIds[0] === file.id && isReceivedFile(d) && chunkOf(d) === undefined,
    );
    const id = idempotentArtifactId(file.id, `reprocess|${earlier.length}`);
    await tracking.writeChildren(tenant, file.id, [
      {
        id,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: run.id,
        // The size routes a file above the Lambda cap to `large` (CR-044).
        blob: {
          key: blob.key,
          ...(blob.offset === undefined ? {} : { offset: blob.offset }),
          ...(blob.length === undefined ? {} : { length: blob.length }),
        },
        ...(filename === undefined ? {} : { filename }),
        ...(channelId === undefined ? {} : { channelId }),
        ...(routeId === undefined ? {} : { routeId }),
      },
    ]);
    if ((await tracking.getArtifact(tenant, id))?.runId !== run.id) {
      throw new SpurError('CONFLICT', 'The file is being reprocessed by another run');
    }
    return {
      queue: 'process',
      job: {
        tenantId: tenant,
        artifactId: id,
        stage: 'received',
        attempt: 0,
        runId: run.id,
        traceparent: newTraceparent(),
      },
      prepare: async () => {
        const old = [...descendants, file].filter((a) => a.status === 'ok' || a.status === 'error');
        await inBatches(old, (a) =>
          tracking.transitionStatus(tenant, a.id, {
            from: a.status,
            to: 'superseded',
            expectVersion: a.version,
          }),
        );
        await tracking.appendEvents(tenant, id, [
          {
            at: clock.now().toISOString(),
            level: 'info',
            code: REPROCESSED_EVENT_CODE,
            message: 'Reprocessed by an operator',
            data: { fileId: file.id, actor: by },
          },
        ]);
      },
      undo: discardRoot(context, tenant, id),
    };
  });
}

const isReceivedFile = ({ kind, direction, stage }: Artifact): boolean =>
  kind === 'file' && direction === 'in' && stage === 'received';

/** Every artifact made from a file, in any status, level by level. */
async function descendantsOf(tracking: TrackingStore, file: Artifact): Promise<Artifact[]> {
  const { tenantId } = file;
  const found = new Map<string, Artifact>();
  let level = [file.id];
  while (level.length > 0) {
    const childIds = new Set<string>();
    for (const parentId of level) {
      let cursor: string | undefined;
      do {
        const page = await tracking.listChildren(
          tenantId,
          parentId,
          cursor === undefined ? {} : { cursor },
        );
        for (const { childId } of page.items) if (!found.has(childId)) childIds.add(childId);
        cursor = page.cursor;
      } while (cursor !== undefined);
    }
    // The status on a link is the one the child was created with.
    await inBatches([...childIds], async (id) => {
      const child = await tracking.getArtifact(tenantId, id);
      if (child !== null) found.set(id, child);
    });
    level = [...childIds];
  }
  return [...found.values()];
}

async function inBatches<T>(items: readonly T[], work: (item: T) => Promise<unknown>) {
  for (let at = 0; at < items.length; at += PARALLEL) {
    await Promise.all(items.slice(at, at + PARALLEL).map(work));
  }
}
