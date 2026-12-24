import { createHash } from 'node:crypto';
import { childId, isSpurError, SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import type { Artifact, MergeBatch, NewArtifact, NewArtifactEvent } from '@spur/ports';
import type { CommitInput } from '../commit.ts';
import { sendJobs } from '../jobs.ts';
import type { MergeWrite } from '../types.ts';

// Merge batches (section 8 stage 4, section 7 merge batch and merge member items, WP-306b).
//
// A merge key names what goes into one interchange: the leg, the receiving partner, the editype, the
// message type and the test flag, plus the run for `per-run`. It is the UUIDv5 of those parts, so it
// has a fixed length and no character of a part can reach the item key.
//
// A batch id is the UUIDv5 of the merge key, a slot and a generation. Everyone who opens a batch at
// the same time proposes the same id, so only one batch is created. The slot is the window number
// for `window` (the clock's seconds divided by the window length) and 0 for `per-run`. The generation
// starts at 0 and goes up while the proposed batch already exists and is no longer open (AC5).
//
// The batch's file is created `queued` at stage `translated` and `counted: false` (CR-031), with the
// id UUIDv5(merge key, batch id). The flush job names it. Its first event, `MERGE_BATCH`, says which
// batch it is: a job message carries only an artifact id (REQ-ENG-002). SPEC-Q-280: point 4.

/** Code of the event on a batch's file that names its batch. */
export const MERGE_BATCH_EVENT_CODE = 'MERGE_BATCH';

/** The queue's longest delay (`JobQueue` port). Longer waits are delayed again in steps. */
export const MAX_JOB_DELAY_SECONDS = 900;

/** Tries to open a batch and join it before the job gives up and runs again. */
const JOIN_ATTEMPTS = 20;

/** Members added at the same time. */
const MEMBER_BATCH = 25;

/** UUIDv5 of a name in the Spur namespace (REQ-CON-007), as `childId` derives ids. */
export function nameId(name: string): string {
  const namespace = Buffer.from(SPUR_ID_NAMESPACE.replaceAll('-', ''), 'hex');
  const hash = createHash('sha1').update(namespace).update(name, 'utf8').digest();
  hash.writeUInt8(((hash.readUInt8(6) & 0x0f) | 0x50) >>> 0, 6);
  hash.writeUInt8(((hash.readUInt8(8) & 0x3f) | 0x80) >>> 0, 8);
  const hex = hash.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

export interface MergeKeyParts {
  policy: 'per-run' | 'window';
  legId: string;
  toPartnerId?: string | undefined;
  editype: string;
  messageType?: string | undefined;
  test: boolean;
  /** Part of the key for `per-run` only. */
  runId: string;
}

/** The merge key of a document (see the top of this file). */
export function mergeKeyOf(parts: MergeKeyParts): string {
  const { policy, legId, toPartnerId, editype, messageType, test, runId } = parts;
  const run = policy === 'per-run' ? runId : null;
  return nameId(
    JSON.stringify([
      'merge-key',
      policy,
      legId,
      toPartnerId ?? null,
      editype,
      messageType ?? null,
      test,
      run,
    ]),
  );
}

export const batchIdOf = (mergeKey: string, slot: number, generation: number): string =>
  nameId(JSON.stringify(['merge-batch', mergeKey, slot, generation]));

export const mergeFileIdOf = (mergeKey: string, batchId: string): string =>
  nameId(JSON.stringify(['merge-file', mergeKey, batchId]));

/**
 * Each run that has `per-run` batches has one more batch that is never flushed: its members are
 * the files of those batches, so the run-completion hook can find them.
 */
export const runIndexOf = (runId: string): { mergeKey: string; batchId: string } => ({
  mergeKey: nameId(JSON.stringify(['merge-run-index', runId])),
  batchId: nameId(JSON.stringify(['merge-run-index-batch', runId])),
});

/** Where a batch's file writes its interchange, and the id of the outbound file it delivers. */
export function mergedOutput(file: Pick<Artifact, 'tenantId' | 'id' | 'createdAt'>): {
  id: string;
  key: string;
} {
  const id = childId(file.id, 'enveloped', 0);
  const day = file.createdAt.slice(0, 10).replaceAll('-', '/');
  return { id, key: `t/${file.tenantId}/out/${day}/${id}` };
}

/** What the `MERGE_BATCH` event holds. */
export interface MergeBatchRef {
  mergeKey: string;
  batchId: string;
  legId: string;
  policy: 'per-run' | 'window';
}

/**
 * Adds the documents to their batches. Commit step after the children, before the next jobs: the
 * documents and the chunk object exist, and the leased artifact still holds its run open. Each call
 * is safe to repeat: members are idempotent per document and batch.
 */
export async function commitMerges(
  input: CommitInput,
  merges: readonly MergeWrite[],
): Promise<void> {
  const groups = new Map<string, MergeWrite[]>();
  for (const merge of merges) {
    const { leg, file } = merge;
    const key = mergeKeyOf({
      policy: leg.mergePolicy.kind,
      legId: leg.id,
      toPartnerId: file.toPartnerId,
      editype: file.editype,
      messageType: file.messageType,
      test: file.test,
      runId: input.artifact.runId,
    });
    groups.set(key, [...(groups.get(key) ?? []), merge]);
  }
  for (const [mergeKey, group] of groups) await join(input, mergeKey, group);
}

async function join(input: CommitInput, mergeKey: string, merges: MergeWrite[]): Promise<void> {
  const { adapters, artifact } = input;
  const { tracking, clock } = adapters;
  const { tenantId } = artifact;
  const [first] = merges as [MergeWrite];
  const policy = first.leg.mergePolicy;
  const now = clock.now().getTime();
  const slot = policy.kind === 'window' ? Math.floor(now / 1000 / policy.windowSeconds) : 0;
  const flushAt =
    policy.kind === 'window'
      ? new Date(now + policy.windowSeconds * 1000).toISOString()
      : undefined;
  let remaining = merges;
  let generation = 0;
  for (let attempt = 0; remaining.length > 0; attempt++) {
    if (attempt >= JOIN_ATTEMPTS) {
      throw new SpurError('INTERNAL', 'No open merge batch could be joined', {
        details: { mergeKey, documents: remaining.length },
      });
    }
    let batch: MergeBatch;
    try {
      const batchId = batchIdOf(mergeKey, slot, generation);
      batch = await tracking.openMergeBatch(tenantId, mergeKey, {
        batchId,
        ...(flushAt === undefined ? {} : { flushAt }),
      });
    } catch (error) {
      // The proposed batch exists and is flushing or flushed: propose the next one.
      if (!isConflict(error)) throw error;
      generation += 1;
      continue;
    }
    const file = await ensureFile(input, mergeKey, batch, first);
    const refused: MergeWrite[] = [];
    const added: MergeWrite[] = [];
    for (let start = 0; start < remaining.length; start += MEMBER_BATCH) {
      await Promise.all(
        remaining.slice(start, start + MEMBER_BATCH).map(async (merge) => {
          try {
            await tracking.addMergeMember(tenantId, {
              mergeKey,
              batchId: batch.batchId,
              artifactId: merge.documentId,
              ref: merge.ref,
            });
            added.push(merge);
          } catch (error) {
            // The batch moved to `flushing` (AC5), or the write met another on the batch item.
            if (!isConflict(error)) throw error;
            refused.push(merge);
          }
        }),
      );
    }
    if (added.length > 0) {
      // Each document links to the file it went into; the file exists, so only links are written.
      await tracking.writeChildGroups(
        tenantId,
        added.map((merge) => ({ parentId: merge.documentId, children: [file] })),
      );
    }
    remaining = refused;
  }
}

/**
 * Creates the batch's file if it does not exist yet, and makes sure that it names its batch and that
 * something will flush it: the delayed flush job of a `window` batch, or the run index entry of a
 * `per-run` one. Those go first and the event last, so a crash in between repeats them; the flush
 * job and the index entry are harmless twice.
 */
async function ensureFile(
  input: CommitInput,
  mergeKey: string,
  batch: MergeBatch,
  first: MergeWrite,
): Promise<NewArtifact> {
  const { adapters, artifact, trace } = input;
  const { tracking, clock, queue } = adapters;
  const { tenantId, runId } = artifact;
  const { leg, file: fields } = first;
  const id = mergeFileIdOf(mergeKey, batch.batchId);
  const file: NewArtifact = {
    id,
    kind: 'file',
    direction: 'out',
    stage: 'translated',
    runId,
    counted: false,
    channelId: leg.channelId,
    test: fields.test,
    editype: fields.editype,
    ...(fields.messageType === undefined ? {} : { messageType: fields.messageType }),
    ...(fields.toPartnerId === undefined ? {} : { toPartnerId: fields.toPartnerId }),
    ...(fields.fromPartnerId === undefined ? {} : { fromPartnerId: fields.fromPartnerId }),
    ...(fields.routeId === undefined ? {} : { routeId: fields.routeId }),
  };
  let stored = await tracking.getArtifact(tenantId, id);
  if (stored === null) {
    await tracking.writeChildGroups(tenantId, [{ parentId: first.documentId, children: [file] }]);
    stored = await tracking.getArtifact(tenantId, id);
    if (stored === null) throw new SpurError('INTERNAL', 'The merge batch file was not created');
  }
  const { items } = await tracking.listEvents(tenantId, id);
  if (items.some((e) => e.code === MERGE_BATCH_EVENT_CODE)) return file;

  const policy = leg.mergePolicy;
  if (policy.kind === 'window') {
    const due = Date.parse(batch.flushAt ?? '') || clock.now().getTime();
    const wait = Math.ceil((due - clock.now().getTime()) / 1000);
    const delaySeconds = Math.min(Math.max(wait, 0), MAX_JOB_DELAY_SECONDS);
    const job = {
      tenantId,
      artifactId: id,
      stage: 'translated' as const,
      attempt: 0,
      runId: stored.runId,
      traceparent: trace.traceparent,
    };
    await sendJobs(queue, 'flush', [job], delaySeconds === 0 ? undefined : { delaySeconds });
  } else {
    const index = runIndexOf(stored.runId);
    await tracking.openMergeBatch(tenantId, index.mergeKey, { batchId: index.batchId });
    await tracking.addMergeMember(tenantId, {
      ...index,
      artifactId: id,
      ref: { key: mergedOutput(stored).key },
    });
  }
  const ref: MergeBatchRef = {
    mergeKey,
    batchId: batch.batchId,
    legId: leg.id,
    policy: policy.kind,
  };
  const event: NewArtifactEvent = {
    at: clock.now().toISOString(),
    level: 'info',
    code: MERGE_BATCH_EVENT_CODE,
    message: 'Merge batch opened',
    data: { ...ref, ...(policy.kind === 'window' ? { windowSeconds: policy.windowSeconds } : {}) },
  };
  await tracking.appendEvents(tenantId, id, [event]);
  return file;
}

export const isConflict = (error: unknown): boolean =>
  isSpurError(error) && error.code === 'CONFLICT';
