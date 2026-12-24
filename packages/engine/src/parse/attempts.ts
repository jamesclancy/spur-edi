import { SpurError } from '@spur/domain';
import type { Artifact, NewArtifactEvent } from '@spur/ports';
import type { StageContext, StageOutcome } from '../types.ts';

/** Code of the event of a retry that found documents or files of the failed attempt. */
export const KEPT_EVENT_CODE = 'RETRY_KEPT_ARTIFACTS';

/** Artifacts read at the same time. */
const BATCH = 25;

/**
 * The run of an operator retry, else undefined. Objects are written once, so a retried file or chunk
 * stores its own under keys with this id: the first attempt may have left some that were made with an
 * older configuration. A job that is delivered again in the same run finds the same keys.
 */
export async function retryRunOf({
  artifact,
  adapters,
}: StageContext): Promise<string | undefined> {
  const { tenantId, runId } = artifact;
  return (await adapters.tracking.getRun(tenantId, runId))?.trigger === 'retry' ? runId : undefined;
}

/**
 * SPEC-Q-279: artifacts are created once too. When the failed attempt got as far as creating some of
 * the artifact's children, a retry keeps them with their trees and bytes. This warning says so,
 * because they do not have the current configuration.
 */
export async function keptEvents(
  { artifact, adapters, clock }: StageContext,
  children: StageOutcome['children'] = [],
): Promise<NewArtifactEvent[]> {
  const ids = children
    .filter(({ parentId }) => parentId === undefined || parentId === artifact.id)
    .flatMap(({ artifacts }) => artifacts.map(({ id }) => id));
  let count = 0;
  for (let at = 0; at < ids.length; at += BATCH) {
    const found = await Promise.all(
      ids.slice(at, at + BATCH).map((id) => adapters.tracking.getArtifact(artifact.tenantId, id)),
    );
    count += found.filter((child) => child !== null && child.runId !== artifact.runId).length;
  }
  if (count === 0) return [];
  return [
    {
      at: clock.now().toISOString(),
      level: 'warn',
      code: KEPT_EVENT_CODE,
      message:
        'The failed attempt had already created part of the result, which keeps its old configuration; reprocess the file to replace it',
      data: { count },
    },
  ];
}

/**
 * The file as it was first received. A reprocessed file is a new artifact below the old one, and
 * control numbers belong to the first, so that a reprocess does not repeat them (Q-278).
 */
export async function firstFileId({ adapters }: StageContext, file: Artifact): Promise<string> {
  let first = file;
  for (let [id] = file.parentIds; id !== undefined; [id] = first.parentIds) {
    const parent = await adapters.tracking.getArtifact(file.tenantId, id);
    if (parent === null) {
      throw new SpurError('NOT_FOUND', 'The file a reprocess started from is missing', {
        details: { id },
      });
    }
    first = parent;
  }
  return first.id;
}
