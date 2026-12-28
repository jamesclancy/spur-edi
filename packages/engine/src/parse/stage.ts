import { createHash } from 'node:crypto';
import { type Editype, isSpurError, SpurError } from '@spur/domain';
import {
  type ByteRange,
  type CodecRegistry,
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  type FieldValidator,
  type Issue,
  type Node,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type {
  Artifact,
  ArtifactBlobRef,
  ArtifactError,
  CompiledOutboundLeg,
  CompiledRoute,
  NewArtifact,
} from '@spur/ports';
import { acknowledge } from '../acks/generate.ts';
import type { ParseResult } from '../acks/results.ts';
import {
  CDX_CONTENT_TYPE,
  type CdxEntry,
  type CdxObject,
  CdxWriter,
  MAX_CDX_TREES,
} from '../cdx/index.ts';
import { planChunks } from '../chunks.ts';
import { toArtifactError } from '../handler.ts';
import { errorFields } from '../logging.ts';
import { readAll } from '../read-all.ts';
import { chunkOf, fanOutChunks } from '../receive/chunk-artifacts.ts';
import { sniffEditype } from '../sniff.ts';
import type { ChildResult, StageContext, StageOutcome } from '../types.ts';
import { firstFileId, keptEvents, retryRunOf } from './attempts.ts';
import { findInboundLeg, GrammarLookup, type InboundLeg } from './config.ts';
import { recordControlNumbers } from './control-numbers.ts';
import { parseRange } from './document.ts';
import { refuseDuplicate } from './duplicates.ts';
import { planIdoc } from './idoc.ts';
import { type IssueError, issueError, withDetailsRef } from './issues.ts';
import {
  type EnvelopeIdentifiers,
  isEdi,
  isNumbered,
  type PlanInput,
  planEdi,
  planPlain,
} from './plan.ts';
import { planTradacoms } from './tradacoms.ts';

/** A document that parsed without errors, as the next step of the process job gets it. */
export interface ParsedDocument {
  /** The document artifact, without its `tree` reference: that is known only at the end. */
  readonly artifact: NewArtifact;
  readonly tree: Node;
  readonly grammar: EffectiveGrammar;
  readonly inbound: InboundLeg;
  readonly identifiers: EnvelopeIdentifiers;
  /** The document's index in its received file; the source order of TRADACOMS files (WP-703b). */
  readonly index?: number;
}

/**
 * A document that leaves the engine: an output of a mapping, or the parsed document itself on a
 * passthrough route. Its artifact is a new one of this job, without its `tree` reference.
 */
export interface OutboundDocument {
  readonly artifact: NewArtifact;
  readonly tree: Node;
  readonly grammar: EffectiveGrammar;
  /** The leg to send it through; without one, the first of the route that matches. */
  readonly leg?: CompiledOutboundLeg;
  /** The artifact its file is a child of, besides the document itself (an acknowledgement). */
  readonly parentId?: string;
}

export interface ProcessContext {
  readonly stage: StageContext;
  /** The received file; for a chunk job, the chunk's root file. */
  readonly file: Artifact;
  /** The received file holds exactly one document, also when the job reads one chunk of it. */
  readonly single: boolean;
  /** The run of an operator retry. Keys of new objects must contain it (`retryRunOf`). */
  readonly retryRunId?: string | undefined;
  /** The job's chunk object. A step appends its output records to it. */
  readonly cdx: CdxWriter;
  /** Takes an error whose details may be too large for the item; call the result when settling. */
  readonly issues: { add(artifactId: string, error: IssueError): () => ArtifactError };
  readonly validateFields: FieldValidator;
  readonly codecs: CodecRegistry;
}

/** Where a record of the chunk object is, by the number `cdx.append` returned. */
export type RecordRef = (record: number) => ArtifactBlobRef;

export type StepOutcome = Pick<
  StageOutcome,
  | 'payloads'
  | 'children'
  | 'childResults'
  | 'sideEffects'
  | 'merges'
  | 'ackResults'
  | 'jobs'
  | 'events'
  | 'otherEvents'
> & {
  /** What the step adds to the document's own artifact, for example status `ok`. */
  document?: Pick<NewArtifact, 'status' | 'businessRef' | 'mappingVersionId'>;
  /** Ids of new artifacts of this job, also of earlier steps, to create with status `ok`. */
  finished?: string[];
};

/** A step after parse, for one job. */
export interface DocumentStep {
  /**
   * Runs once per parsed document, in file order, while that document's tree is live. The function
   * it returns runs when every document is done and the chunk object is finished. It gives what to
   * commit, or throws to fail the whole job.
   *
   * `outbound` holds what the steps before this one made of the document. A step adds its own.
   */
  run(
    document: ParsedDocument,
    outbound: OutboundDocument[],
  ): Promise<(ref: RecordRef) => StepOutcome>;
  /**
   * Sends documents that no parsed document led to: the acknowledgements of the file. Runs once,
   * after the last document. Only the envelope step has it.
   */
  send?(
    route: CompiledRoute,
    outbound: readonly OutboundDocument[],
  ): Promise<(ref: RecordRef) => StepOutcome>;
  /** Called once after the last document, also when the job failed. */
  close?(): Promise<void>;
}

/** Starts a step at the beginning of a job: translate (WP-305) and envelope (WP-306). */
export type ProcessStep = (context: ProcessContext) => DocumentStep;

export const registry = createCodecRegistry();

/** The process job of a received file or of one chunk: see `createProcessStage`. */
export async function runProcess(
  context: StageContext,
  starts: readonly ProcessStep[],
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
    // Q-862: a receive killed before its inbound-seen record left this file unchecked.
    const refused = await refuseDuplicate(context, file, bytes);
    if (refused !== undefined) return refused;
    const chunks = planChunks(bytes, editype);
    // The receive stage's fan-out again: the sweep, a retry or a reprocess sent the root's job.
    if (chunks.length > 1) return { ...fanOutChunks({ ...file, ...fields }, chunks), fields };
  }

  const range = chunk && { start: chunk.offset, end: chunk.offset + chunk.length };
  const grammars = new GrammarLookup(config);
  const input: PlanInput = { bytes, chunk: range, leg, config, grammars, registry };
  const plan = planFile(input, editype);
  const retryRunId = await retryRunOf(context);
  const objectKey = [processPrefix(file), retryRunId, chunk?.index ?? 0]
    .filter((part) => part !== undefined)
    .join('/');
  const cdx = new CdxWriter();
  const issues = new IssueObject(objectKey, file.id);
  const validateFields = createFieldValidator({ codeLists: codeListLookup(config.codeLists) });
  const shared: ProcessContext = {
    stage: context,
    file,
    single: 'documents' in plan && plan.single,
    retryRunId,
    cdx,
    issues,
    validateFields,
    codecs: registry,
  };
  /** The file's acknowledgements, from what this job parsed or the issues that failed the file. */
  const acknowledgeFile = async (
    parsed: readonly ParseResult[] | { failed: readonly Issue[] },
    steps: readonly DocumentStep[],
  ): Promise<(ref: RecordRef) => StepOutcome[]> => {
    if (!isEdi(editype)) return () => [];
    // An error in a document of another chunk is that chunk's own, and must not fail this job.
    const parseAgain = (answering: ByteRange): ParseResult[] => {
      const again = planEdi({ ...input, answering }, editype);
      return ('documents' in again ? again.documents : []).flatMap((document) => {
        try {
          const { issues } = parseRange(bytes, document, registry, validateFields);
          return [{ plan: document, issues }];
        } catch (error) {
          if (!isSpurError(error)) throw error;
          return [];
        }
      });
    };
    const { interchanges = [] } = plan;
    const at = chunk && range && { ...range, index: chunk.index };
    return acknowledge(
      {
        context: shared,
        inbound,
        editype,
        bytes,
        grammars,
        chunk: at,
        interchanges,
        parsed,
        parseAgain,
      },
      steps,
    );
  };

  if ('issues' in plan) {
    const settle = issues.add(artifact.id, issueError(plan.issues) as IssueError);
    const steps = starts.map((start) => start(shared));
    let acks: (ref: RecordRef) => StepOutcome[];
    try {
      acks = await acknowledgeFile({ failed: plan.issues }, steps);
    } finally {
      await closeSteps(steps, context);
    }
    const payloads = issues.finish();
    const object = cdx.finish();
    // Named by its content, as the issue object: the file can be retried with other settings.
    const key = `${objectKey}.acks-${contentHash(object.bytes)}.cdx`;
    const outcome = mergeOutcomes(acks((record) => recordRef(key, object.records[record])));
    if (object.records.length > 0) payloads.push(cdxPayload(key, file.id, object));
    payloads.push(...(outcome.payloads ?? []));
    return { ...outcome, status: 'error', error: settle(), payloads, fields };
  }
  const { documents } = plan;
  if (documents.length > MAX_CDX_TREES) {
    throw new SpurError('FILE_TOO_LARGE', `One job parses at most ${MAX_CDX_TREES} documents`, {
      details: { documents: documents.length, limit: MAX_CDX_TREES },
    });
  }

  const recorded = isNumbered(editype)
    ? await recordControlNumbers(context, editype, await firstFileId(context, file), documents)
    : undefined;

  const results: ParseResult[] = [];
  const settled: ((ref: RecordRef) => StepOutcome[])[] = [];
  let parsed = 0;
  const steps = starts.map((start) => start(shared));
  try {
    for (const [position, document] of documents.entries()) {
      const { grammar, range, index = position, identifiers = {} } = document;
      const id = context.childId('parsed', index);
      const { tree, issues: found } = parseRange(bytes, document, registry, validateFields);
      results.push({ plan: document, issues: found });
      const error = issueError(found);
      const duplicate = recorded?.errors.get(position);
      const failed = error !== undefined || duplicate !== undefined;
      const record = appendTree(cdx, id, tree, failed, grammar);
      const child: NewArtifact = {
        id,
        kind: 'document',
        direction: 'in',
        stage: 'parsed',
        runId: artifact.runId,
        ...document.fields,
        ...fields,
        messageType: grammar.grammar.messageType,
        ...(file.channelId === undefined ? {} : { channelId: file.channelId }),
        blob: { key, offset: range.start, length: range.end - range.start },
      };
      const settle =
        error === undefined
          ? duplicate && (() => toArtifactError(duplicate))
          : issues.add(id, error);
      const after: ((ref: RecordRef) => StepOutcome)[] = [];
      if (!failed) {
        parsed += 1;
        // Passthrough routes skip translation (section 8 stage 2).
        const outbound: OutboundDocument[] =
          route.mode === 'passthrough' ? [{ artifact: child, tree, grammar }] : [];
        const document = { artifact: child, tree, grammar, inbound, identifiers, index };
        for (const step of steps) after.push(await step.run(document, outbound));
      }
      settled.push((ref) => {
        const outcomes = after.map((settleStep) => settleStep(ref));
        const own: NewArtifact = Object.assign(
          { ...child, ...(record === undefined ? {} : { tree: ref(record) }) },
          ...outcomes.map((o) => o.document),
        );
        const failure: ChildResult[] =
          settle === undefined
            ? []
            : [{ artifactId: id, stage: 'parsed', status: 'error', error: settle() }];
        return [{ children: [{ artifacts: [own] }], childResults: failure }, ...outcomes];
      });
    }
    settled.push(await acknowledgeFile(results, steps));
  } finally {
    await closeSteps(steps, context);
  }

  const issuePayloads = issues.finish();
  const chunkKey = `${objectKey}.cdx`;
  const object = cdx.finish();
  const outcomes = settled.flatMap((settle) =>
    settle((record) => recordRef(chunkKey, object.records[record])),
  );
  metrics.emit('DocumentsParsed', parsed, { Editype: editype });
  const merged = mergeOutcomes(outcomes);
  const kept = retryRunId === undefined ? [] : await keptEvents(context, merged.children);
  for (const child of merged.childResults ?? []) {
    if (child.status === 'error') metrics.emit('Errors', 1, { Code: child.error.code });
  }
  return {
    ...merged,
    payloads: [
      ...(object.records.length === 0 ? [] : [cdxPayload(chunkKey, file.id, object)]),
      ...issuePayloads,
      ...(merged.payloads ?? []),
    ],
    events: [...(recorded?.events ?? []), ...kept, ...(merged.events ?? [])],
    fields,
  };
}

/** A step that cannot close must not hide the job's own result or error. */
export async function closeSteps(
  steps: readonly DocumentStep[],
  { log }: StageContext,
): Promise<void> {
  for (const step of steps) {
    try {
      await step.close?.();
    } catch (error) {
      log.warn('process.close_failed', errorFields(error));
    }
  }
}

export function planFile(input: PlanInput, editype: Editype): ReturnType<typeof planEdi> {
  // An editype without a registered codec (raw, or a v1.1 one before its codec lands) fails the
  // file with CONFIG_INVALID naming the editype, before any grammar lookup (CR-043).
  input.registry.get(editype);
  // Q-744 point 1: `template` is write only, so an inbound leg naming it reads nothing (WP-706).
  if (editype === 'template') {
    throw new SpurError(
      'CONFIG_INVALID',
      'The template editype is write only; no inbound leg reads it',
      {
        details: { editype },
      },
    );
  }
  if (editype === 'idoc') return planIdoc(input);
  if (editype === 'tradacoms') return planTradacoms(input);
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
export function processPrefix({ tenantId, id, createdAt }: Artifact): string {
  return `t/${tenantId}/proc/${createdAt.slice(0, 10).replaceAll('-', '/')}/${id}`;
}

/**
 * Appends a document's tree as a `tree` record, followed by the record that names its grammar
 * (`appendGrammar`). Returns the tree's record number; undefined when a failed document's tree does
 * not fit the object.
 */
export function appendTree(
  cdx: CdxWriter,
  id: string,
  tree: Node,
  failed: boolean,
  grammar: EffectiveGrammar,
): number | undefined {
  let record: number;
  try {
    record = cdx.append('tree', id, tree);
  } catch (error) {
    if (tooLarge(failed, error)) return undefined;
    throw error;
  }
  appendGrammar(cdx, id, grammar, failed);
  return record;
}

/** The name and version of the grammar a stored tree was checked with (SPEC-Q-540). */
export interface StoredGrammar {
  readonly messageType: string;
  readonly version: number;
}

/**
 * SPEC-Q-540: appends, right after a document's stored tree, an `output` record of the same artifact
 * that names the grammar the tree was checked with, `{ grammar: { messageType, version } }`. A retry
 * writes the document with that grammar again (`parse/restart.ts`). The tree record and the artifact
 * item stay as they are, so every reader of a stored tree is unchanged.
 */
export function appendGrammar(
  cdx: CdxWriter,
  id: string,
  { grammar }: EffectiveGrammar,
  failed = false,
): void {
  const named: StoredGrammar = { messageType: grammar.messageType, version: grammar.version };
  try {
    cdx.append('output', id, { grammar: named });
  } catch (error) {
    if (!tooLarge(failed, error)) throw error;
  }
}

/** A failed document whose records do not fit is stored without them. */
const tooLarge = (failed: boolean, error: unknown): boolean =>
  failed && isSpurError(error) && error.code === 'FILE_TOO_LARGE';

export const recordRef = (key: string, entry: CdxEntry | undefined): ArtifactBlobRef => {
  if (entry === undefined) throw new SpurError('INTERNAL', 'Unknown chunk object record');
  return { key, offset: entry.offset, length: entry.length };
};

export const cdxPayload = (key: string, artifactId: string, { bytes }: CdxObject) => ({
  key,
  body: bytes,
  meta: { artifactId, contentType: CDX_CONTENT_TYPE },
});

/**
 * Error details too large for their item (REQ-TRK-004), all in one object beside the chunk object.
 * Its key has a hash of its content: a file that failed can be retried, and must not then find the
 * details of the earlier attempt under its write-once key.
 */
export class IssueObject {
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
  add(artifactId: string, { error, oversize }: IssueError): () => ArtifactError {
    if (!oversize) return () => error;
    const record = this.#cdx.append('issues', artifactId, error.details);
    return () => withDetailsRef(error, recordRef(this.#key, this.#object?.records[record]));
  }

  finish(): NonNullable<StageOutcome['payloads']> {
    if (this.#cdx.size === 0) return [];
    this.#object = this.#cdx.finish();
    this.#key = `${this.#prefix}.issues-${contentHash(this.#object.bytes)}.cdx`;
    return [cdxPayload(this.#key, this.#fileId, this.#object)];
  }
}

const contentHash = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 16);

export function mergeOutcomes(outcomes: readonly StepOutcome[]): StepOutcome {
  // One write for all children of the job's artifact: links go out in batches.
  const finished = new Set(outcomes.flatMap((o) => o.finished ?? []));
  const own = outcomes
    .flatMap((o) => o.children ?? [])
    .map((child) => ({
      ...child,
      artifacts: child.artifacts.map(
        (a): NewArtifact => (finished.has(a.id) ? { ...a, status: 'ok' } : a),
      ),
    }));
  const artifacts = own.filter((c) => c.parentId === undefined).flatMap((c) => c.artifacts);
  return {
    payloads: outcomes.flatMap((o) => o.payloads ?? []),
    children: [{ artifacts }, ...own.filter((c) => c.parentId !== undefined)],
    childResults: outcomes.flatMap((o) => o.childResults ?? []),
    sideEffects: outcomes.flatMap((o) => o.sideEffects ?? []),
    merges: outcomes.flatMap((o) => o.merges ?? []),
    ackResults: outcomes.flatMap((o) => o.ackResults ?? []),
    jobs: outcomes.flatMap((o) => o.jobs ?? []),
    events: outcomes.flatMap((o) => o.events ?? []),
    otherEvents: outcomes.flatMap((o) => o.otherEvents ?? []),
  };
}
