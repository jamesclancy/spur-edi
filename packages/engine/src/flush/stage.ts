import { SpurError } from '@spur/domain';
import type { Node, WriteResult } from '@spur/edi-core';
import type {
  CompiledConfig,
  CompiledOutboundLeg,
  CompiledRoute,
  MergeBatch,
  MergeMember,
  NewArtifact,
  TrackingStore,
} from '@spur/ports';
import { z } from 'zod';
import { readCdxRecord } from '../cdx/index.ts';
import { contentTypeOf } from '../content-types.ts';
import { fileGroups } from '../envelope/files.ts';
import { batchRefOf, isConflict, MAX_JOB_DELAY_SECONDS, mergedOutput } from '../envelope/merge.ts';
import {
  type ControlLevel,
  type ControlLimits,
  controlLimits,
  controlNumber,
  recordGroupNumbers,
  STANDARD_LEVELS,
} from '../envelope/numbers.ts';
import { overrideSettings } from '../envelope/override.ts';
import { PasswordCache } from '../envelope/passwords.ts';
import { envelopeSettings } from '../envelope/profile.ts';
import {
  type Content,
  functionalId,
  writeEdifact,
  writeTradacoms,
  writeX12Groups,
} from '../envelope/write.ts';
import { toArtifactError } from '../handler.ts';
import { HookRunner, hookPartner, isHookError } from '../hooks/index.ts';
import { GrammarLookup } from '../parse/config.ts';
import { issueError } from '../parse/issues.ts';
import { isEdi } from '../parse/plan.ts';
import { type RecordedGrammar, recordedGrammar } from '../parse/recorded-grammar.ts';
import { DEFAULT_MAX_FILE_BYTES } from '../receive/limits.ts';
import type { StageContext, StageDefinition, StageOutcome, StageRequeue } from '../types.ts';

/** Code of the event on a batch's file that says how many documents it merged. */
export const MERGED_EVENT_CODE = 'MERGED';

/** How long a flush job waits for its file to name its batch (see `commitMerges`). */
const NO_BATCH_DELAY_SECONDS = 30;
/** Waits for a file that names no batch before the flush gives up. */
const NO_BATCH_ATTEMPTS = 10;
/** Member records read at the same time. */
const READ_BATCH = 16;

const recordSchema = z.union([
  z.object({
    tree: z.custom<Node>((v) => typeof v === 'object' && v !== null),
    // Absent in a record written before the envelope step named the grammar.
    grammar: z
      .object({ messageType: z.string().min(1), version: z.number().int().positive() })
      .optional(),
    // WP-703b: a TRADACOMS member's file group; absent in a record written before it.
    file: z
      .object({
        group: z.string().min(1),
        size: z.number().int().positive(),
        role: z.enum(['header', 'detail', 'trailer']),
        index: z.number().int().nonnegative(),
        order: z.number().int().nonnegative(),
        sort: z.object({
          createdAt: z.string(),
          fileId: z.string(),
          document: z.number().int().nonnegative(),
        }),
      })
      .optional(),
  }),
  z.object({ base64: z.base64() }),
]);

/**
 * The `flush` job (section 8 "Physical jobs"): envelope for one merge batch. It leases the batch's
 * file, closes the batch (`open` to `flushing`), reads every member, writes one interchange with
 * fresh control numbers, closes the batch (`flushed`) and completes the file at `enveloped`. The
 * interchange goes into a new outbound file, the file's child, which the deliver job leases:
 * SPEC-Q-282: point 1. When the profile names an envelope override hook, it runs once for the batch
 * (Q-748; see `writeMerged`).
 *
 * Every step is safe to repeat. Numbers are taken as one range per level, owned by the outbound
 * file's id, so a re-run writes the same bytes (REQ-ENG-005, REQ-ENV-003, CR-040). A merged file
 * above the file cap is neither stored nor sent: the file ends in `FILE_TOO_LARGE` (NFR-06).
 *
 * The stage holds back an early flush of an open `per-run` batch (WP-306c): while the batch's run
 * may still add documents, the file is requeued with the longest delay and the batch stays open, so
 * a duplicated, stray or re-sent job cannot close it before the run ends. A batch already
 * `flushing` or `flushed` is closed, so it is never held back. If the job that should flush a batch
 * is lost, the lost-flush sweep of the `every15m` housekeeping pass (`sweepLostFlushes`) sends it
 * again once it is overdue (`flushDue`).
 */
export const flushStage: StageDefinition = createFlushStage();

export interface FlushOptions {
  /**
   * Size cap of a merged file in bytes; `maxFileBytesFrom(env)` reads it, as for the receive sink.
   * Default 50 MB (NFR-06, section 4).
   */
  maxFileBytes?: number;
}

/** The `flush` stage with the worker's file cap; `flushStage` is it with the default cap. */
export function createFlushStage(options: FlushOptions = {}): StageDefinition {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  return { queue: 'flush', stage: 'translated', run: (ctx) => flush(ctx, maxFileBytes) };
}

async function flush(
  ctx: StageContext,
  maxFileBytes: number,
): Promise<StageOutcome | { requeue: StageRequeue }> {
  const { artifact, adapters, clock, job, config } = ctx;
  const { tracking } = adapters;
  const { tenantId } = artifact;
  const ref = await batchRefOf(tracking, tenantId, artifact.id);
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
  if (
    batch.status === 'open' &&
    ref.policy === 'per-run' &&
    !(await runCanAddNothing(tracking, tenantId, artifact.runId))
  ) {
    // WP-306c: an early flush job, from any sender, never closes the batch of a run that may still
    // add documents. The run's completion check sends the flush that closes it (CR-031).
    return { requeue: { delaySeconds: MAX_JOB_DELAY_SECONDS, attempt: job.attempt } };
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

  const { route, leg } = legOf(config, ref.legId);
  const output = mergedOutput(artifact);
  const records = await readRecords(ctx, members);
  // Q-748: one hook session for the flush job, opened only if the profile names a hook, and
  // always closed.
  const hooks = new HookRunner({ tenantId, config, adapters, log: ctx.log });
  let written: Merged;
  try {
    written = await writeMerged(ctx, { route, leg }, output.id, members, records, hooks);
  } catch (error) {
    // Q-748: a hook error fails the merged file with the hook's code (SPEC-Q-390 tenant code).
    if (!isHookError(error)) throw error;
    const failure = toArtifactError(error);
    if (error.tenantCode !== undefined) failure.tenantCode = error.tenantCode;
    return { status: 'error', error: failure };
  } finally {
    await hooks.close();
  }
  const rejected = issueError(written.issues);
  if (rejected !== undefined) {
    // SPEC-Q-282: point 5. The batch stays `flushing` and its documents stay `ok`.
    return { status: 'error', error: { ...rejected.error, code: 'SERIALIZE_INVALID' } };
  }
  const { bytes, controlRef, groupNumbers = [] } = written;
  if (bytes.length > maxFileBytes) {
    // SPEC-Q-447: NFR-06 at the flush. Nothing is stored or sent; as for SERIALIZE_INVALID the
    // batch stays `flushing` and its documents stay `ok` (Q-282 point 5).
    return {
      status: 'error',
      error: {
        code: 'FILE_TOO_LARGE',
        message: 'The merged file is larger than the size cap',
        details: {
          batchId,
          bytes: bytes.length,
          maxBytes: maxFileBytes,
          documents: members.length,
        },
      },
    };
  }
  const { runId, editype, messageType, fromPartnerId, toPartnerId, routeId, test } = artifact;
  if (toPartnerId !== undefined && groupNumbers.length > 0) {
    await recordGroupNumbers(tracking, tenantId, toPartnerId, output.id, groupNumbers);
  }
  if (batch.status === 'flushing') await close(tracking, tenantId, batch, 'flushed');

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

/**
 * Whether a `per-run` batch's run can add no more documents (WP-306c), by the proof `checkRun` uses
 * before it sends the run's flush jobs (CR-031): the run is no longer `running`, or it is `running`,
 * not `open`, and a snapshot of its counts shows nothing pending. A plain count read can show a
 * false zero, so only the snapshot decides.
 */
async function runCanAddNothing(
  tracking: Pick<TrackingStore, 'getRun' | 'getRunCounts'>,
  tenantId: string,
  runId: string,
): Promise<boolean> {
  const run = await tracking.getRun(tenantId, runId);
  if (run === null) {
    // SPEC-Q-305: reported like a missing batch, neither flushed nor held for ever.
    throw new SpurError('NOT_FOUND', 'The run of the merge batch does not exist', {
      details: { runId },
    });
  }
  if (run.status !== 'running') return true;
  if (run.open === true) return false;
  return (await tracking.getRunCounts(tenantId, runId, { snapshot: true })).pending === 0;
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

/** The batch's leg and the route it belongs to. */
interface LegOf {
  readonly route: CompiledRoute;
  readonly leg: CompiledOutboundLeg;
}

function legOf(config: CompiledConfig, legId: string): LegOf {
  for (const route of config.routes) {
    const leg = route.outbound.find((l) => l.id === legId);
    if (leg !== undefined) return { route, leg };
  }
  throw new SpurError('CONFIG_INVALID', 'The outbound leg of the merge batch no longer exists', {
    details: { legId },
  });
}

type MergedRecord = z.infer<typeof recordSchema>;
/** The name and version of a member's grammar, as its record gives them. */
export type MemberGrammar = RecordedGrammar;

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
  /** ISA13, UNB 0020 or TRADACOMS STX element 5. */
  controlRef?: string;
  /** GS06 of each group of an X12 file (CR-034). */
  groupNumbers?: string[];
}

/**
 * One file for all documents: one interchange for EDI and TRADACOMS, a JSON array for JSON (Q-249). The time in
 * the envelope is when the batch's file was created, so a re-run writes the same bytes.
 *
 * Q-748: when the profile, read now, names an override hook, it runs once for the batch on its
 * first member in member order, before any number is taken (REQ-ENV-003), and its values apply to
 * the whole interchange.
 */
async function writeMerged(
  ctx: StageContext,
  { route, leg }: LegOf,
  outputId: string,
  members: readonly MergeMember[],
  records: readonly MergedRecord[],
  hooks: HookRunner,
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
  if (
    editype === undefined ||
    !(isEdi(editype) || editype === 'tradacoms') ||
    messageType === undefined
  ) {
    throw new SpurError('CONFIG_INVALID', 'Documents of this editype cannot be merged', {
      details: { editype: editype ?? null },
    });
  }
  if (toPartnerId === undefined) {
    throw new SpurError('PARTNER_UNKNOWN', 'An EDI document needs a receiving partner');
  }
  const grammars = new GrammarLookup(config);
  const contents: Content[] = records.map((r) => {
    if (!('tree' in r)) throw new SpurError('INTERNAL', 'Damaged EDI member');
    return { tree: r.tree, grammar: recordedGrammar(grammars, editype, messageType, r.grammar) };
  });
  const at = new Date(artifact.createdAt);
  if (editype === 'tradacoms') {
    // WP-703: one transmission, one counter value for STX element 5; MHD references 1..n (Q-825).
    const resolved = envelopeSettings(config, leg, editype, toPartnerId);
    if (resolved.editype !== 'tradacoms') throw new SpurError('INTERNAL', 'Wrong profile editype');
    // WP-703b: the files in source order, each in the order the envelope step found.
    const files = tradacomsFiles(members, records, contents);
    if ('issues' in files) return files;
    const range = numbering(
      adapters.tracking,
      artifact.tenantId,
      editype,
      toPartnerId,
      outputId,
      controlLimits(resolved),
    );
    const reference = (await range('transmission', 1))(0);
    const written = writeTradacoms(files, resolved, reference, { at });
    return { ...written, controlRef: reference };
  }
  let settings = envelopeSettings(config, leg, editype, toPartnerId);
  const [first] = contents;
  const [firstMember] = members;
  if (settings.overrideHook !== undefined && first !== undefined && firstMember !== undefined) {
    // Q-748
    const { grammar } = first.grammar;
    settings = await overrideSettings({
      runner: hooks,
      config,
      log: ctx.log,
      settings,
      ref: settings.overrideHook,
      // As a mapping sees its input: the message type of the grammar (section 8 stage 2).
      document: { editype: grammar.editype, messageType: grammar.messageType, tree: first.tree },
      context: {
        route: { code: route.code },
        partners: {
          from: hookPartner(config, artifact.fromPartnerId),
          to: hookPartner(config, toPartnerId),
        },
        envelope: { test: test ?? false },
      },
      at,
      documentId: firstMember.artifactId,
    });
  }
  const limits = controlLimits(settings);
  const range = numbering(
    adapters.tracking,
    artifact.tenantId,
    editype,
    toPartnerId,
    outputId,
    limits,
  );
  if (settings.editype === 'x12') {
    // One group per functional id, in order of first use; each group keeps its members in order.
    const byId = new Map<string, Content[]>();
    for (const content of contents) {
      const id = functionalId(content, settings);
      const members = byId.get(id);
      if (members === undefined) byId.set(id, [content]);
      else members.push(content);
    }
    const isa = (await range('isa', 1))(0);
    const gs = await range('gs', byId.size);
    const st = await range('st', contents.length);
    const groups = [];
    let offset = 0;
    for (const [index, members] of [...byId.values()].entries()) {
      const documents = members.map((content) => ({ ...content, controlNumber: st(offset++) }));
      groups.push({ controlNumber: gs(index), documents });
    }
    const groupNumbers = groups.map((g) => g.controlNumber);
    return {
      ...writeX12Groups(groups, settings, isa, { test, at }),
      controlRef: isa,
      groupNumbers,
    };
  }
  const unb = (await range('unb', 1))(0);
  const unh = await range('unh', contents.length);
  const documents = contents.map((content, index) => ({ ...content, reference: unh(index) }));
  const passwords = await new PasswordCache(adapters.secrets).edifact(settings);
  // SPEC-Q-274: point 7. A test document never goes out as production.
  const marked = { ...settings, testIndicator: settings.testIndicator || test };
  return { ...writeEdifact(documents, marked, unb, { at, passwords }), controlRef: unb };
}

/**
 * The members of a TRADACOMS batch in transmission order (WP-703b, Q-895 point 5): file groups by
 * their source (inbound file creation time, file id, input document index), then group, and each
 * group's members in the order the envelope step found. A member whose record has no group (one
 * written before WP-703b) is a group of its own, after the others, in document id order. A group
 * with fewer members in the batch than it has is refused, so no incomplete file is sent.
 */
export function tradacomsFiles(
  members: readonly MergeMember[],
  records: readonly MergedRecord[],
  contents: readonly Content[],
): Content[] | WriteResult {
  const entries = members.map((member, i) => {
    const record = records[i];
    const file = record !== undefined && 'tree' in record ? record.file : undefined;
    return { member, file, content: contents[i] as Content };
  });
  const grouped = fileGroups(
    entries.filter((e) => e.file !== undefined),
    (e) => e.file?.group ?? '',
  );
  for (const { key, items } of grouped) {
    const size = items[0]?.file?.size ?? 0;
    if (items.length !== size) {
      return {
        bytes: new Uint8Array(),
        issues: [
          {
            code: 'SERIALIZE_INVALID',
            severity: 'error',
            // Q-905
            message: `A TRADACOMS file of ${size} documents has ${items.length} in the batch`,
            field: key,
          },
        ],
      };
    }
  }
  const sortKey = (e: (typeof entries)[number]): string[] => {
    const f = e.file;
    if (f === undefined) return ['1', e.member.artifactId];
    const document = String(f.sort.document).padStart(10, '0');
    const order = String(f.order).padStart(10, '0');
    return ['0', f.sort.createdAt, f.sort.fileId, document, f.group, order];
  };
  const compare = (a: string[], b: string[]): number => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] ?? '';
      const y = b[i] ?? '';
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  };
  return entries
    .map((e) => ({ e, key: sortKey(e) }))
    .sort((a, b) => compare(a.key, b.key))
    .map(({ e }) => e.content);
}

/** The grammar a member is written with: the record's, by the shared helper (SPEC-Q-540, WP-715). */
export { recordedGrammar as memberGrammar };

/**
 * Control numbers of the merged file (REQ-ENV-003, CR-040): one range per level and key, owned by
 * the file with call index 0, so a flush costs a fixed number of counter calls and a re-run reads
 * the same first values back (REQ-ENG-005). A closed batch's member list is final, so a re-run asks
 * for the same `count`. The returned function gives the number at an offset in the range, through
 * the profile's wrap-around `limits`; a range that crosses a limit needs nothing more (Q-274, Q-335).
 */
function numbering(
  tracking: Pick<TrackingStore, 'allocateCounterRange'>,
  tenantId: string,
  standard: 'x12' | 'edifact' | 'tradacoms',
  partnerId: string,
  fileId: string,
  limits: ControlLimits,
): (level: ControlLevel, count: number) => Promise<(offset: number) => string> {
  const levels: readonly ControlLevel[] = STANDARD_LEVELS[standard];
  return async (level, count) => {
    if (!levels.includes(level)) throw new SpurError('INTERNAL', 'Unknown control level');
    const key = `ctl:${standard}:${level}:${partnerId}`;
    const owner = { artifactId: fileId, callIndex: 0 };
    const first = await tracking.allocateCounterRange(tenantId, key, owner, count);
    return (offset) => controlNumber(level, first + BigInt(offset), limits);
  };
}

function joined(parts: readonly Buffer[], separator: Buffer): Buffer[] {
  return parts.flatMap((part, i) => (i === 0 ? [part] : [separator, part]));
}
