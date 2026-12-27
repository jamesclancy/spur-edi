import { parseCommonInboundSettings } from '@spur/channels';
import { SpurError } from '@spur/domain';
import type { Artifact } from '@spur/ports';
import { sha256Hex } from '../receive/objects.ts';
import type { StageContext, StageOutcome } from '../types.ts';
import { firstFileId } from './attempts.ts';

const DAY_SECONDS = 86_400;
const DUPLICATE_MESSAGE =
  'A file with the same name and content was received within the duplicate window';

/**
 * Q-862: the duplicate check of REQ-CH-003 once more, by the process job of a received file, before
 * anything of the file is parsed or cut into chunks. Undefined when the file goes on; otherwise the
 * outcome that refuses it under the channel's duplicate policy, as the receive stage would have.
 *
 * The receive stage creates the file and then records it as seen. A receive killed in between
 * leaves a `queued` file that was never checked, and whatever sends its job later (the queued safety
 * net, CR-035, or an operator retry once that job failed for another reason) would put its documents
 * through a second time. So every job of a received file reads the seen record. "This file" is the
 * file as first received: for a reprocess, the file the chain of reprocesses started from.
 * - The record names this file, the normal case: one read, nothing written.
 * - It is missing: within this file's window the job records it, first writer wins, so a later
 *   receive of the same file is a duplicate of this one, or this one of a receive that got there
 *   first. Past the window nothing is written: no receipt now is a duplicate of this file.
 * - It names another file, written while this file was still within its window: this file is a
 *   duplicate, refused unless the policy is `allow`. A record written after this file's window
 *   names a later receipt that came once this file's own record had expired, so this file goes on
 *   (an operator retry or reprocess of an old file). SPEC-Q-873
 */
export async function refuseDuplicate(
  context: StageContext,
  file: Artifact,
  bytes: Uint8Array,
): Promise<StageOutcome | undefined> {
  const { channelId, filename } = file;
  if (channelId === undefined || filename === undefined) return undefined;
  const { tracking } = context.adapters;
  // SPEC-Q-872: the policy of the snapshot's channel now, the defaults when it is gone.
  const channel = context.config.channels.find((c) => c.id === channelId);
  const { duplicatePolicy, duplicateWindowDays } = parseCommonInboundSettings(
    channel?.settings ?? {},
  );
  const first = await firstFile(context, file);
  const windowEnds = Date.parse(first.createdAt) + duplicateWindowDays * DAY_SECONDS * 1000;
  const now = context.clock.now();
  const key = { channelId, sha256: sha256Hex(bytes), filename };

  let owner = await tracking
    .getInboundSeen(file.tenantId, key)
    .then((seen) => seen && { id: seen.firstArtifactId, seenAt: Date.parse(seen.seenAt) });
  if (owner === null) {
    if (now.getTime() >= windowEnds) return undefined;
    const written = await tracking.recordInboundSeen(file.tenantId, {
      ...key,
      seenAt: now.toISOString(),
      artifactId: first.id,
      ttlSeconds: duplicateWindowDays * DAY_SECONDS,
    });
    // Another writer got there between the read and the write: its record is from now.
    owner = { id: written.artifactId, seenAt: now.getTime() };
  }
  if (owner.id === first.id || owner.seenAt >= windowEnds || duplicatePolicy === 'allow') {
    return undefined;
  }

  const code = 'DUPLICATE_FILE';
  const details = { firstArtifactId: owner.id };
  context.log.info('file.duplicate_refused', {
    policy: duplicatePolicy,
    firstArtifactId: owner.id,
  });
  if (duplicatePolicy === 'error') {
    return { status: 'error', error: { code, message: DUPLICATE_MESSAGE, details } };
  }
  return {
    status: 'discarded',
    events: [
      { at: now.toISOString(), level: 'info', code, message: DUPLICATE_MESSAGE, data: details },
    ],
  };
}

/** The file as first received: the file itself, or the start of its chain of reprocesses. */
async function firstFile(context: StageContext, file: Artifact): Promise<Artifact> {
  if (file.parentIds.length === 0) return file;
  const id = await firstFileId(context, file);
  const first = await context.adapters.tracking.getArtifact(file.tenantId, id);
  if (first === null) {
    throw new SpurError('NOT_FOUND', 'The file a reprocess started from is missing', {
      details: { id },
    });
  }
  return first;
}
