import { createHash } from 'node:crypto';
import { type Editype, isSpurError, SpurError } from '@spur/domain';
import {
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  type Node,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type { Artifact, ArtifactBlobRef, NewArtifact } from '@spur/ports';
import {
  CDX_CONTENT_TYPE,
  type CdxEntry,
  type CdxObject,
  CdxWriter,
  MAX_CDX_RECORDS,
} from '../cdx/index.ts';
import { planChunks } from '../chunks.ts';
import { readAll } from '../read-all.ts';
import { chunkOf, fanOutChunks } from '../receive/chunk-artifacts.ts';
import { sniffEditype } from '../sniff.ts';
import type { StageContext, StageDefinition, StageOutcome } from '../types.ts';
import { findInboundLeg, GrammarLookup, type InboundLeg } from './config.ts';
import { parseRange } from './document.ts';
import { type IssueError, issueError, withDetailsRef } from './issues.ts';
import { isEdi, type PlanInput, planEdi, planPlain } from './plan.ts';

/** A document that parsed without errors, as the next step of the process job gets it. */
export interface ParsedDocument {
  /** The document artifact, without its `tree` reference: that is known only at the end. */
  readonly artifact: NewArtifact;
  readonly tree: Node;
  readonly grammar: EffectiveGrammar;
  readonly inbound: InboundLeg;
}

export interface ProcessContext {
  readonly stage: StageContext;
  /** The job's chunk object. A step appends its output records to it. */
  readonly cdx: CdxWriter;
}

/** Where a record of the chunk object is, by the number `cdx.append` returned. */
export type RecordRef = (record: number) => ArtifactBlobRef;

export type StepOutcome = Pick<
  StageOutcome,
  'payloads' | 'children' | 'childErrors' | 'sideEffects' | 'jobs' | 'events'
>;

/**
 * A step after parse in the same job: translate (WP-305) and envelope (WP-306). It runs once per
 * parsed document, in file order, while that document's tree is live. The function it returns runs
 * when the chunk object is finished and gives what to commit.
 */
export type DocumentStep = (
  document: ParsedDocument,
  context: ProcessContext,
) => Promise<(ref: RecordRef) => StepOutcome>;

const registry = createCodecRegistry();

/**
 * The process job (section 8): parse a received file, or one chunk of it, then hand each document
 * to `steps`. Without steps the documents stay `queued` at stage `parsed`.
 */
export function createProcessStage(steps: readonly DocumentStep[] = []): StageDefinition {
  return { queue: 'process', stage: 'received', run: (context) => runProcess(context, steps) };
}

async function runProcess(
  context: StageContext,
  steps: readonly DocumentStep[],
): Promise<StageOutcome> {
  const { artifact, config, job, metrics } = context;
  const chunk = job.chunk ?? chunkOf(artifact);
  const file = chunk === undefined ? artifact : await rootFile(context);
  const inbound = findInboundLeg(config, file.channelId);
  const { route, leg } = inbound;
  if (file.blob === undefined) {
    throw new SpurError('NOT_FOUND', 'The file has no stored bytes', { details: { id: file.id } });
  }
  const { key } = file.blob;
  const bytes = await readAll(await context.adapters.blobs.get(key));
  const editype = leg.editype ?? sniffEditype(bytes);
  if (editype === undefined) {
    throw new SpurError('CONFIG_INVALID', 'The inbound leg names no editype and none is detected');
  }

  const fields = { editype, routeId: route.id };
  if (chunk === undefined) {
    const chunks = planChunks(bytes, editype);
    // The receive stage's fan-out again: the sweep, a retry or a reprocess sent the root's job.
    if (chunks.length > 1) return { ...fanOutChunks({ ...file, ...fields }, chunks), fields };
  }

  const plan = planFile(
    {
      bytes,
      chunk: chunk && { start: chunk.offset, end: chunk.offset + chunk.length },
      leg,
      config,
      grammars: new GrammarLookup(config),
      registry,
    },
    editype,
  );
  const objectKey = `${processPrefix(file)}/${chunk?.index ?? 0}`;
  if ('issues' in plan) {
    const issues = new IssueObject(objectKey, file.id);
    const settle = issues.add(artifact.id, issueError(plan.issues) as IssueError);
    const payloads = issues.finish();
    return { status: 'error', error: settle(), payloads, fields };
  }
  const { documents } = plan;
  if (documents.length > MAX_CDX_RECORDS) {
    // SPEC-Q-265
    throw new SpurError('FILE_TOO_LARGE', `One job parses at most ${MAX_CDX_RECORDS} documents`, {
      details: { documents: documents.length, limit: MAX_CDX_RECORDS },
    });
  }

  const cdx = new CdxWriter();
  const issues = new IssueObject(objectKey, file.id);
  const validateFields = createFieldValidator({ codeLists: codeListLookup(config.codeLists) });
  const settled: ((ref: RecordRef) => StepOutcome)[] = [];
  const failed: string[] = [];
  for (const [index, document] of documents.entries()) {
    const { grammar, range } = document;
    const id = context.childId('parsed', index);
    const { tree, issues: found } = parseRange(bytes, document, registry, validateFields);
    const error = issueError(found);
    const record = appendTree(cdx, id, tree, error !== undefined);
    const child: NewArtifact = {
      id,
      kind: 'document',
      direction: 'in',
      stage: 'parsed',
      runId: job.runId,
      ...document.fields,
      ...fields,
      messageType: grammar.grammar.messageType,
      ...(file.channelId === undefined ? {} : { channelId: file.channelId }),
      blob: { key, offset: range.start, length: range.end - range.start },
    };
    const settle = error && issues.add(id, error);
    settled.push((ref) => ({
      children: [
        { artifacts: [{ ...child, ...(record === undefined ? {} : { tree: ref(record) }) }] },
      ],
      ...(settle && { childErrors: [{ artifactId: id, stage: 'parsed', error: settle() }] }),
    }));
    if (error !== undefined) {
      failed.push(error.error.code);
      continue;
    }
    for (const step of steps) {
      settled.push(
        await step({ artifact: child, tree, grammar, inbound }, { stage: context, cdx }),
      );
    }
  }

  const issuePayloads = issues.finish();
  const chunkKey = `${objectKey}.cdx`;
  const object = cdx.finish();
  const outcomes = settled.map((settle) =>
    settle((record) => recordRef(chunkKey, object.records[record])),
  );
  metrics.emit('DocumentsParsed', documents.length - failed.length, { Editype: editype });
  for (const code of failed) metrics.emit('Errors', 1, { Code: code });
  return {
    ...mergeOutcomes(outcomes),
    payloads: [
      ...(object.records.length === 0 ? [] : [cdxPayload(chunkKey, file.id, object)]),
      ...issuePayloads,
      ...outcomes.flatMap((o) => o.payloads ?? []),
    ],
    fields,
  };
}

function planFile(input: PlanInput, editype: Editype): ReturnType<typeof planEdi> {
  return isEdi(editype) ? planEdi(input, editype) : planPlain(input, editype);
}

/**
 * The received file of a chunk job, which names the chunk's own artifact, a child of the file
 * (Q-259): channel, bytes, envelope and object key come from the file.
 */
async function rootFile({ artifact, job, adapters }: StageContext): Promise<Artifact> {
  const [parentId] = artifact.parentIds;
  const file =
    parentId === undefined ? null : await adapters.tracking.getArtifact(job.tenantId, parentId);
  if (file === null) {
    throw new SpurError('NOT_FOUND', 'A chunk job needs a chunk artifact with its file as parent', {
      details: { id: artifact.id },
    });
  }
  return file;
}

/** Section 7 `proc/`. The date is the file's, not the clock's, so a re-run gives the same key. */
function processPrefix({ tenantId, id, createdAt }: Artifact): string {
  return `t/${tenantId}/proc/${createdAt.slice(0, 10).replaceAll('-', '/')}/${id}`;
}

/** Adds a tree; the tree of a failed document is left out when it does not fit. */
function appendTree(cdx: CdxWriter, id: string, tree: Node, failed: boolean): number | undefined {
  try {
    return cdx.append('tree', id, tree);
  } catch (error) {
    if (failed && isSpurError(error) && error.code === 'FILE_TOO_LARGE') return undefined;
    throw error;
  }
}

const recordRef = (key: string, entry: CdxEntry | undefined): ArtifactBlobRef => {
  if (entry === undefined) throw new SpurError('INTERNAL', 'Unknown chunk object record');
  return { key, offset: entry.offset, length: entry.length };
};

const cdxPayload = (key: string, artifactId: string, { bytes }: CdxObject) => ({
  key,
  body: bytes,
  meta: { artifactId, contentType: CDX_CONTENT_TYPE },
});

/**
 * Error details too large for their item (REQ-TRK-004), all in one object beside the chunk object.
 * Its key has a hash of its content: a file that failed can be retried, and must not then find the
 * details of the earlier attempt under its write-once key.
 */
class IssueObject {
  readonly #cdx = new CdxWriter();
  readonly #prefix: string;
  readonly #fileId: string;
  #key = '';
  #object: CdxObject | undefined;

  constructor(prefix: string, fileId: string) {
    this.#prefix = prefix;
    this.#fileId = fileId;
  }

  /** Returns the error as the item carries it, to be called after `finish`. */
  add(artifactId: string, { error, oversize }: IssueError) {
    if (!oversize) return () => error;
    const record = this.#cdx.append('issues', artifactId, error.details);
    return () => withDetailsRef(error, recordRef(this.#key, this.#object?.records[record]));
  }

  finish(): NonNullable<StageOutcome['payloads']> {
    if (this.#cdx.size === 0) return [];
    this.#object = this.#cdx.finish();
    const hash = createHash('sha256').update(this.#object.bytes).digest('hex').slice(0, 16);
    this.#key = `${this.#prefix}.issues-${hash}.cdx`;
    return [cdxPayload(this.#key, this.#fileId, this.#object)];
  }
}

function mergeOutcomes(outcomes: readonly StepOutcome[]): StepOutcome {
  // One write for all children of the job's artifact: links go out in batches.
  const own = outcomes.flatMap((o) => o.children ?? []);
  const artifacts = own.filter((c) => c.parentId === undefined).flatMap((c) => c.artifacts);
  return {
    children: [{ artifacts }, ...own.filter((c) => c.parentId !== undefined)],
    childErrors: outcomes.flatMap((o) => o.childErrors ?? []),
    sideEffects: outcomes.flatMap((o) => o.sideEffects ?? []),
    jobs: outcomes.flatMap((o) => o.jobs ?? []),
    events: outcomes.flatMap((o) => o.events ?? []),
  };
}
