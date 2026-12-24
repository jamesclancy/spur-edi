import { SpurError } from '@spur/domain';
import type { Node, WriteResult } from '@spur/edi-core';
import type {
  Artifact,
  CompiledConfig,
  CompiledOutboundLeg,
  MergeBatch,
  MergeMember,
  NewArtifact,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';
import { readCdxRecord } from '../cdx/index.ts';
import { contentTypeOf } from '../content-types.ts';
import {
  isConflict,
  MAX_JOB_DELAY_SECONDS,
  MERGE_BATCH_EVENT_CODE,
  type MergeBatchRef,
  mergedOutput,
} from '../envelope/merge.ts';
import { type ControlLevel, controlNumber, STANDARD_LEVELS } from '../envelope/numbers.ts';
import { PasswordCache } from '../envelope/passwords.ts';
import { envelopeSettings } from '../envelope/profile.ts';
import { type Content, functionalId, writeEdifact, writeX12Groups } from '../envelope/write.ts';
import { GrammarLookup } from '../parse/config.ts';
import { issueError } from '../parse/issues.ts';
import { isEdi } from '../parse/plan.ts';
import type { StageContext, StageDefinition, StageOutcome, StageRequeue } from '../types.ts';

/** Code of the event on a batch's file that says how many documents it merged. */
export const MERGED_EVENT_CODE = 'MERGED';

/** How long a flush job waits for its file to name its batch (see `commitMerges`). */
const NO_BATCH_DELAY_SECONDS = 30;
/** Waits for a file that names no batch before the flush gives up. */
const NO_BATCH_ATTEMPTS = 10;
/** Member records read at the same time. */
const READ_BATCH = 16;

const refSchema = z.object({
  mergeKey: z.string().min(1),
  batchId: z.string().min(1),
  legId: z.string().min(1),
  policy: z.enum(['per-run', 'window']),
});

const recordSchema = z.union([
  z.object({ tree: z.custom<Node>((v) => typeof v === 'object' && v !== null) }),
  z.object({ base64: z.base64() }),
]);

/**
 * The `flush` job (section 8 "Physical jobs"): envelope for one merge batch. It leases the batch's
 * file, closes the batch (`open` to `flushing`), reads every member, writes one interchange with
 * fresh control numbers, closes the batch (`flushed`) and completes the file at `enveloped`. The
 * interchange goes into a new outbound file, the file's child, which the deliver job leases:
 * SPEC-Q-280: point 1.
 *
 * Every step is safe to repeat. Numbers are allocated by the outbound file's id and the document's
 * place, so a re-run writes the same bytes (REQ-ENG-005, REQ-ENV-003).
 */
export const flushStage: StageDefinition = {
  queue: 'flush',
  stage: 'translated',
  run: flush,
};

async function flush(ctx: StageContext): Promise<StageOutcome | { requeue: StageRequeue }> {
  const { artifact, adapters, clock, job, config } = ctx;
  const { tracking } = adapters;
  const { tenantId } = artifact;
  const ref = await batchOf(tracking, artifact);
  if (ref === undefined) {
    // The envelope step sends a window's flush job just before it records the batch.
    if (job.attempt >= NO_BATCH_ATTEMPTS) {
      throw new SpurError('NOT_FOUND', 'The file names no merge batch', {
        details: { id: artifact.id },
      });
    }
    return { requeue: { delaySeconds: NO_BATCH_DELAY_SECONDS, attempt: job.attempt + 1 } };
  }
  const { mergeKey, batchId } = ref;
  let batch = await tracking.getMergeBatch(tenantId, mergeKey, batchId);
  if (batch === null) {
    throw new SpurError('NOT_FOUND', 'The merge batch does not exist', { details: { batchId } });
  }
  if (batch.status === 'open' && ref.policy === 'window') {
    const wait = Math.ceil((Date.parse(batch.flushAt ?? '') - clock.now().getTime()) / 1000);
    // A window over the queue's longest delay is waited for in steps (AC2).
    if (wait > 0) {
      return {
        requeue: { delaySeconds: Math.min(wait, MAX_JOB_DELAY_SECONDS), attempt: job.attempt },
      };
    }
  }
  if (batch.status === 'open') batch = await close(tracking, tenantId, batch, 'flushing');

  const members = await membersOf(tracking, tenantId, batch);
  const at = clock.now().toISOString();
  if (members.length === 0) {
    // Every document that meant to join went to the next batch.
    if (batch.status === 'flushing') await close(tracking, tenantId, batch, 'flushed');
    return {
      status: 'discarded',
      events: [{ at, level: 'info', code: MERGED_EVENT_CODE, message: 'The batch is empty' }],
    };
  }

  const leg = legOf(config, ref.legId);
  const output = mergedOutput(artifact);
  const records = await readRecords(ctx, members);
  const written = await writeMerged(ctx, leg, output.id, records);
  const rejected = issueError(written.issues);
  if (rejected !== undefined) {
    return { status: 'error', error: { ...rejected.error, code: 'SERIALIZE_INVALID' } };
  }
  if (batch.status === 'flushing') await close(tracking, tenantId, batch, 'flushed');

  const { bytes, controlRef } = written;
  const { runId, editype, messageType, fromPartnerId, toPartnerId, routeId, test } = artifact;
  const file: NewArtifact = {
    id: output.id,
    kind: 'file',
    direction: 'out',
    stage: 'enveloped',
    runId,
    // Like the batch's file, the merged file does not hold a run open (CR-031 open point 3).
    counted: false,
    channelId: leg.channelId,
    test,
    blob: { key: output.key, offset: 0, length: bytes.length },
    ...(routeId === undefined ? {} : { routeId }),
    ...(editype === undefined ? {} : { editype }),
    ...(messageType === undefined ? {} : { messageType }),
    ...(fromPartnerId === undefined ? {} : { fromPartnerId }),
    ...(toPartnerId === undefined ? {} : { toPartnerId }),
    ...(controlRef === undefined ? {} : { controlRef }),
  };
  return {
    stage: 'enveloped',
    payloads: [
      {
        key: output.key,
        body: bytes,
        meta: { artifactId: output.id, contentType: contentTypeOf(editype) },
      },
    ],
    children: [{ artifacts: [file] }],
    jobs: [{ queue: 'deliver', artifactId: output.id, stage: 'enveloped' }],
    events: [
      {
        at,
        level: 'info',
        code: MERGED_EVENT_CODE,
        message: 'Merged the batch into one file',
        data: { batchId, documents: members.length, fileId: output.id },
      },
    ],
  };
}

/** The batch the file was opened for, from its `MERGE_BATCH` event. */
async function batchOf(
  tracking: Pick<TrackingStore, 'listEvents'>,
  { tenantId, id }: Artifact,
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

/** Moves the batch on; a batch that an earlier run already moved is read again. */
async function close(
  tracking: Pick<TrackingStore, 'closeMergeBatch' | 'getMergeBatch'>,
  tenantId: string,
  { mergeKey, batchId }: MergeBatch,
  to: 'flushing' | 'flushed',
): Promise<MergeBatch> {
  try {
    return await tracking.closeMergeBatch(tenantId, mergeKey, batchId, to);
  } catch (error) {
    if (!isConflict(error)) throw error;
    const now = await tracking.getMergeBatch(tenantId, mergeKey, batchId);
    if (now === null || now.status === 'open') throw error;
    return now;
  }
}

/**
 * Every member, in key order: by document id, so a re-run sees the same order. Once the batch is
 * not open, no member can be added, so the list is final; one that is shorter than the batch's count
 * is read again later.
 */
async function membersOf(
  tracking: Pick<TrackingStore, 'listMergeMembers'>,
  tenantId: string,
  { mergeKey, batchId, memberCount }: MergeBatch,
): Promise<MergeMember[]> {
  const members: MergeMember[] = [];
  let cursor: string | undefined;
  do {
    const page = await tracking.listMergeMembers(
      tenantId,
      mergeKey,
      batchId,
      cursor === undefined ? {} : { cursor },
    );
    members.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  if (members.length !== memberCount) {
    throw new SpurError('INTERNAL', 'The merge batch lists fewer members than it counts', {
      details: { batchId, listed: members.length, counted: memberCount },
    });
  }
  return members;
}

function legOf(config: CompiledConfig, legId: string): CompiledOutboundLeg {
  for (const route of config.routes) {
    const leg = route.outbound.find((l) => l.id === legId);
    if (leg !== undefined) return leg;
  }
  throw new SpurError('CONFIG_INVALID', 'The outbound leg of the merge batch no longer exists', {
    details: { legId },
  });
}

type MergedRecord = z.infer<typeof recordSchema>;

async function readRecords(
  { adapters }: StageContext,
  members: readonly MergeMember[],
): Promise<MergedRecord[]> {
  const records: MergedRecord[] = [];
  for (let start = 0; start < members.length; start += READ_BATCH) {
    const batch = members.slice(start, start + READ_BATCH);
    const read = await Promise.all(batch.map((m) => readCdxRecord(adapters.blobs, m.ref)));
    for (const body of read) {
      const parsed = recordSchema.safeParse(body);
      if (!parsed.success) throw new SpurError('INTERNAL', 'Damaged merge member record');
      records.push(parsed.data);
    }
  }
  return records;
}

interface Merged extends WriteResult {
  /** ISA13 or UNB 0020. */
  controlRef?: string;
}

/**
 * One file for all documents: one interchange for EDI, a JSON array for JSON (Q-249). The time in
 * the envelope is when the batch's file was created, so a re-run writes the same bytes.
 */
async function writeMerged(
  ctx: StageContext,
  leg: CompiledOutboundLeg,
  outputId: string,
  records: readonly MergedRecord[],
): Promise<Merged> {
  const { artifact, config, adapters } = ctx;
  const { editype, messageType, toPartnerId, test } = artifact;
  if (editype === 'json') {
    const parts = records.map((r) => ('base64' in r ? Buffer.from(r.base64, 'base64') : null));
    if (parts.some((p) => p === null)) throw new SpurError('INTERNAL', 'Damaged JSON member');
    const body = Buffer.concat(
      [Buffer.from('['), ...joined(parts as Buffer[], Buffer.from(','))].concat(Buffer.from(']')),
    );
    return { bytes: body, issues: [] };
  }
  if (editype === undefined || !isEdi(editype) || messageType === undefined) {
    throw new SpurError('CONFIG_INVALID', 'Documents of this editype cannot be merged', {
      details: { editype: editype ?? null },
    });
  }
  if (toPartnerId === undefined) {
    throw new SpurError('PARTNER_UNKNOWN', 'An EDI document needs a receiving partner');
  }
  const grammar = new GrammarLookup(config).get(editype, messageType);
  const contents: Content[] = records.map((r) => {
    if (!('tree' in r)) throw new SpurError('INTERNAL', 'Damaged EDI member');
    return { tree: r.tree, grammar };
  });
  const settings = envelopeSettings(config, leg, editype, toPartnerId);
  const at = new Date(artifact.createdAt);
  const next = numbering(adapters.tracking, artifact.tenantId, editype, toPartnerId, outputId);
  if (settings.editype === 'x12') {
    const isa = await next('isa', 0);
    // One group per functional id, in order of first use.
    const byId = new Map<string, Content[]>();
    for (const content of contents) {
      const id = functionalId(content.tree, content.grammar);
      byId.set(id, [...(byId.get(id) ?? []), content]);
    }
    const groups = [];
    let st = 0;
    for (const [index, members] of [...byId.values()].entries()) {
      const documents = [];
      for (const content of members)
        documents.push({ ...content, controlNumber: await next('st', st++) });
      groups.push({ controlNumber: await next('gs', index), documents });
    }
    return { ...writeX12Groups(groups, settings, isa, { test, at }), controlRef: isa };
  }
  const unb = await next('unb', 0);
  const documents = [];
  for (const [index, content] of contents.entries()) {
    documents.push({ ...content, reference: await next('unh', index) });
  }
  const passwords = await new PasswordCache(adapters.secrets).edifact(settings);
  // SPEC-Q-274: point 7. A test document never goes out as production.
  const marked = { ...settings, testIndicator: settings.testIndicator || test };
  return { ...writeEdifact(documents, marked, unb, { at, passwords }), controlRef: unb };
}

/**
 * Control numbers of the merged file (REQ-ENV-003): the file owns the allocations, and the call
 * index is the group's or the document's place, so a re-run reads the same numbers back.
 */
function numbering(
  tracking: Pick<TrackingStore, 'allocateCounter'>,
  tenantId: string,
  standard: 'x12' | 'edifact',
  partnerId: string,
  fileId: string,
): (level: ControlLevel, callIndex: number) => Promise<string> {
  const levels: readonly ControlLevel[] = STANDARD_LEVELS[standard];
  return async (level, callIndex) => {
    if (!levels.includes(level)) throw new SpurError('INTERNAL', 'Unknown control level');
    const key = `ctl:${standard}:${level}:${partnerId}`;
    const value = await tracking.allocateCounter(tenantId, key, { artifactId: fileId, callIndex });
    return controlNumber(level, value);
  };
}

function joined(parts: readonly Buffer[], separator: Buffer): Buffer[] {
  return parts.flatMap((part, i) => (i === 0 ? [part] : [separator, part]));
}
