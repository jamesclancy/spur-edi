import { createHash } from 'node:crypto';
import { childId, isSpurError, mergeBatchCap, SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import type {
  Artifact,
  MergeBatch,
  NewArtifact,
  NewArtifactEvent,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';
import type { CommitInput } from '../commit.ts';
import { sendJobs } from '../jobs.ts';
import type { MergeWrite } from '../types.ts';

// Merge batches (section 8 stage 4, section 7 merge batch and merge member items, WP-306b).
//
// A merge key names what goes into one interchange: the leg, the receiving partner, the editype, the
// message type and the test flag, plus the run for `per-run`. For TRADACOMS the message type is left
// out, so the header, detail and trailer messages of a file share a batch (WP-703b, Q-895). It is the UUIDv5 of those parts, so it
// has a fixed length and no character of a part can reach the item key.
//
// A batch id is the UUIDv5 of the merge key, a slot and a generation. Everyone who opens a batch at
// the same time proposes the same id, so only one batch is created. The slot is the window number
// for `window` (the clock's seconds divided by the window length) and 0 for `per-run`. The generation
// starts at 0 and goes up while the proposed batch already exists and is no longer open (AC5).
//
// The batch's file is created `queued` at stage `translated` and `counted: false` (CR-031), with the
// id UUIDv5(merge key, batch id). The flush job names it. Its first event, `MERGE_BATCH`, says which
// batch it is: a job message carries only an artifact id (REQ-ENG-002). SPEC-Q-282: point 4.
//
// The file carries the `MERGEQ#` keys of GSI5 while it waits (CR-036). If the flush job it was
// promised is lost (dead-letter queue, purge), the lost-flush sweep of the `every15m` housekeeping
// pass sends it again once it is overdue (WP-306c, `flushDue`): a `window` batch once `flushAt` plus
// `STALE_QUEUED_SECONDS` has passed, a `per-run` batch once its run ended that long ago, and a batch
// left `flushing` once its file is that old. The flush stage itself holds back a flush that reaches
// an open `per-run` batch while its run may still add documents.
//
// A batch holds at most `maxDocuments` documents and `maxBytes` bytes (CR-040 section 1, option B).
// The join adds, in input order, the documents that fit the counts it read from the batch item. When
// the next document would pass a limit, or the batch is full, it closes the batch (`open` to
// `flushing`) and sends its flush job with no delay; the flush stage flushes a `flushing` batch at
// once, also a `per-run` one whose run is still open (CR-040 open point 3). The documents left go to
// the next generation. Joins that run at the same time each check the counts they read, so a batch
// can end above its limits by what the others added in between (Q-447). If a join dies between the
// close and the flush job, the lost-flush sweep sends the job once the batch file is overdue.
//
// The documents of one TRADACOMS file group (`MergeWrite.group`) join as a unit (WP-703b, Q-895
// point 5): a group that does not fit the open batch closes it and goes to the next generation
// whole. The envelope step fails a group that no batch could hold with FILE_TOO_LARGE first.

/** Code of the event on a batch's file that names its batch. */
export const MERGE_BATCH_EVENT_CODE = 'MERGE_BATCH';

/** The queue's longest delay (`JobQueue` port). Longer waits are delayed again in steps. */
export const MAX_JOB_DELAY_SECONDS = 900;

/** Rounds in a row in which every add was refused before the job gives up and runs again. */
const JOIN_ATTEMPTS = 20;

/** How far past the generation it proposed a join looks for the generation of an open batch. */
const GENERATION_LOOKAHEAD = 1_000;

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
  // WP-703b: a TRADACOMS file holds messages of several types.
  const type = editype === 'tradacoms' ? null : (messageType ?? null);
  return nameId(
    JSON.stringify(['merge-key', policy, legId, toPartnerId ?? null, editype, type, test, run]),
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

const refSchema = z.object({
  mergeKey: z.string().min(1),
  batchId: z.string().min(1),
  legId: z.string().min(1),
  policy: z.enum(['per-run', 'window']),
});

/** What the `MERGE_BATCH` event holds. */
export type MergeBatchRef = z.infer<typeof refSchema>;

/** The batch a file was opened for, from its `MERGE_BATCH` event; undefined for any other file. */
export async function batchRefOf(
  tracking: Pick<TrackingStore, 'listEvents'>,
  tenantId: string,
  id: string,
): Promise<MergeBatchRef | undefined> {
  let cursor: string | undefined;
  do {
    const page = await tracking.listEvents(tenantId, id, cursor === undefined ? {} : { cursor });
    const event = page.items.find((e) => e.code === MERGE_BATCH_EVENT_CODE);
    if (event !== undefined) {
      const parsed = refSchema.safeParse(event.data);
      if (!parsed.success) throw new SpurError('INTERNAL', 'Damaged merge batch event');
      return parsed.data;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return undefined;
}

/**
 * Adds the documents to their batches. Commit step after the children, before the next jobs: the
 * documents and the chunk object exist, and the leased artifact still holds its run open. Each call
 * is safe to repeat (REQ-ENG-005): a document that is a member of any batch already is left out, so
 * a re-run never adds it to a second batch after its first one closed, nor under another run's key
 * after an operator retry.
 */
export async function commitMerges(
  input: CommitInput,
  merges: readonly MergeWrite[],
): Promise<void> {
  const merged = await mergedDocuments(input, merges);
  const groups = new Map<string, MergeWrite[]>();
  for (const merge of merges) {
    if (merged.has(merge.documentId)) continue;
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
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [merge]);
    else group.push(merge);
  }
  for (const [mergeKey, group] of groups) await join(input, mergeKey, group);
}

/**
 * The documents that are members of a batch already. `join` links a document to its batch's file
 * before it adds the member, so every member has a link: each file the document links to names its
 * batch, and the batch's member list says whether the document got in. A link without a member is
 * left by a crash between the two writes, or by an add the batch refused; that document joins again.
 */
async function mergedDocuments(
  { adapters: { tracking }, artifact: { tenantId } }: CommitInput,
  merges: readonly MergeWrite[],
): Promise<Set<string>> {
  const refs = new Map<string, Promise<MergeBatchRef | undefined>>();
  const members = new Map<string, Promise<Set<string>>>();
  const memberIds = async ({ mergeKey, batchId }: MergeBatchRef): Promise<Set<string>> => {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await tracking.listMergeMembers(
        tenantId,
        mergeKey,
        batchId,
        cursor === undefined ? {} : { cursor },
      );
      for (const member of page.items) ids.add(member.artifactId);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return ids;
  };
  const isMember = async (documentId: string): Promise<boolean> => {
    let cursor: string | undefined;
    do {
      const page = await tracking.listChildren(
        tenantId,
        documentId,
        cursor === undefined ? {} : { cursor },
      );
      for (const link of page.items) {
        if (link.kind !== 'file') continue;
        const ref = cached(refs, link.childId, () => batchRefOf(tracking, tenantId, link.childId));
        const found = await ref;
        if (found === undefined) continue;
        const key = `${found.mergeKey}|${found.batchId}`;
        if ((await cached(members, key, () => memberIds(found))).has(documentId)) return true;
      }
      cursor = page.cursor;
    } while (cursor !== undefined);
    return false;
  };
  const merged = new Set<string>();
  for (let start = 0; start < merges.length; start += MEMBER_BATCH) {
    await Promise.all(
      merges.slice(start, start + MEMBER_BATCH).map(async ({ documentId }) => {
        if (await isMember(documentId)) merged.add(documentId);
      }),
    );
  }
  return merged;
}

function cached<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  let value = cache.get(key);
  if (value === undefined) {
    value = load();
    cache.set(key, value);
  }
  return value;
}

async function join(input: CommitInput, mergeKey: string, merges: MergeWrite[]): Promise<void> {
  const { adapters, artifact } = input;
  const { tracking, clock } = adapters;
  const { tenantId } = artifact;
  const [first] = merges as [MergeWrite];
  const policy = first.leg.mergePolicy;
  const { maxDocuments, maxBytes } = mergeBatchCap(policy);
  // The envelope step fails such a document first with FILE_TOO_LARGE, so one that gets here is a
  // bug (WP-325). No batch could ever hold it, and the loop below would open and close empty
  // batches without end, so it fails before any batch is written.
  const tooLarge = unitsOf(merges).find(
    (unit) => unit.length > maxDocuments || sizeOf(unit) > maxBytes,
  )?.[0];
  if (tooLarge !== undefined) {
    throw new SpurError('INTERNAL', 'A document is larger than the merge batch cap', {
      details: { documentId: tooLarge.documentId, size: tooLarge.size, maxBytes },
    });
  }
  const now = clock.now().getTime();
  const slot = policy.kind === 'window' ? Math.floor(now / 1000 / policy.windowSeconds) : 0;
  const flushAt =
    policy.kind === 'window'
      ? new Date(now + policy.windowSeconds * 1000).toISOString()
      : undefined;
  // Input order: the place of each document, so refused ones go back where they were.
  const order = new Map(merges.map((merge, i) => [merge.documentId, i]));
  let remaining = merges;
  let generation = 0;
  let stalled = 0;
  while (remaining.length > 0) {
    if (stalled >= JOIN_ATTEMPTS) {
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
    // The open batch may be a later generation than the one proposed, or a batch of an earlier
    // slot whose window job has not run yet (`openMergeBatch` returns any open batch of the key).
    const found = generationOf(mergeKey, slot, batch.batchId, generation);
    if (found !== undefined) generation = found;
    const file = await ensureFile(input, mergeKey, batch, first);

    // The documents that fit the counts read (CR-040 section 1), in input order; a TRADACOMS file
    // group fits whole or not at all (WP-703b).
    let count = batch.memberCount;
    let bytes = batch.bytes;
    let fits = 0;
    for (const unit of unitsOf(remaining)) {
      const size = sizeOf(unit);
      if (count + unit.length > maxDocuments || bytes + size > maxBytes) break;
      count += unit.length;
      bytes += size;
      fits += unit.length;
    }
    const taken = remaining.slice(0, fits);
    const left = remaining.slice(fits);
    const refused = taken.length === 0 ? [] : await addMembers(input, mergeKey, batch, file, taken);
    if (refused.length === 0 && (left.length > 0 || count >= maxDocuments)) {
      // Full: close it and flush it now. The documents left join the next generation, or the
      // first one of this slot when the closed batch was of an earlier slot (WP-325).
      await closeFull(input, mergeKey, batch, file);
      if (found !== undefined) generation += 1;
    }
    stalled = taken.length > 0 && refused.length === taken.length ? stalled + 1 : 0;
    remaining = [...refused, ...left].sort(
      (a, b) => (order.get(a.documentId) ?? 0) - (order.get(b.documentId) ?? 0),
    );
  }
}

/** Runs of documents that join together: a TRADACOMS file group, else each document alone. */
function unitsOf(merges: readonly MergeWrite[]): MergeWrite[][] {
  const units: MergeWrite[][] = [];
  for (const merge of merges) {
    const last = units.at(-1);
    if (merge.group !== undefined && last?.[0]?.group === merge.group) last.push(merge);
    else units.push([merge]);
  }
  return units;
}

const sizeOf = (unit: readonly MergeWrite[]): number => unit.reduce((n, m) => n + m.size, 0);

/** The generation of `batchId` in the slot, looked for from `from` on; undefined if not found. */
function generationOf(
  mergeKey: string,
  slot: number,
  batchId: string,
  from: number,
): number | undefined {
  for (let g = from; g < from + GENERATION_LOOKAHEAD; g++) {
    if (batchIdOf(mergeKey, slot, g) === batchId) return g;
  }
  return undefined;
}

/** Links the documents to the batch file, then adds them; returns those the batch refused. */
async function addMembers(
  { adapters: { tracking }, artifact: { tenantId } }: CommitInput,
  mergeKey: string,
  batch: MergeBatch,
  { file }: BatchFile,
  merges: readonly MergeWrite[],
): Promise<MergeWrite[]> {
  // Links first: a member always has one, so a re-run finds it (`mergedDocuments`). The file
  // exists, so only links are written.
  await tracking.writeChildGroups(
    tenantId,
    merges.map((merge) => ({ parentId: merge.documentId, children: [file] })),
  );
  const refused: MergeWrite[] = [];
  for (let start = 0; start < merges.length; start += MEMBER_BATCH) {
    await Promise.all(
      merges.slice(start, start + MEMBER_BATCH).map(async (merge) => {
        try {
          await tracking.addMergeMember(tenantId, {
            mergeKey,
            batchId: batch.batchId,
            artifactId: merge.documentId,
            ref: merge.ref,
            size: merge.size,
          });
        } catch (error) {
          // The batch moved to `flushing` (AC5), or the write met another on the batch item.
          if (!isConflict(error)) throw error;
          refused.push(merge);
        }
      }),
    );
  }
  return refused;
}

/**
 * Closes a full batch and sends its flush job with no delay (CR-040 section 1). A batch someone else
 * closed already is left to them: the join that closed it, or the flush that is running on it.
 */
async function closeFull(
  input: CommitInput,
  mergeKey: string,
  batch: MergeBatch,
  { file, runId }: BatchFile,
): Promise<void> {
  const { adapters, artifact, trace } = input;
  const { tenantId } = artifact;
  try {
    await adapters.tracking.closeMergeBatch(tenantId, mergeKey, batch.batchId, 'flushing');
  } catch (error) {
    if (!isConflict(error)) throw error;
    return;
  }
  const job = {
    tenantId,
    artifactId: file.id,
    stage: 'translated' as const,
    attempt: 0,
    runId,
    traceparent: trace.traceparent,
  };
  await sendJobs(adapters.queue, 'flush', [job]);
}

/** A batch's file, and the run its flush jobs carry. */
interface BatchFile {
  file: NewArtifact;
  runId: string;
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
): Promise<BatchFile> {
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
  if (items.some((e) => e.code === MERGE_BATCH_EVENT_CODE)) return { file, runId: stored.runId };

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
      // The run index member names a batch file, not a document (CR-040).
      size: 0,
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
  return { file, runId: stored.runId };
}

export const isConflict = (error: unknown): boolean =>
  isSpurError(error) && error.code === 'CONFLICT';
