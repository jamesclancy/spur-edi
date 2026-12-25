import { type Editype, SpurError } from '@spur/domain';
import { codeListLookup, createFieldValidator, type Node } from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type {
  Artifact,
  ArtifactError,
  ArtifactFields,
  NewArtifact,
  NewArtifactEvent,
} from '@spur/ports';
import { z } from 'zod';
import { acknowledgementSource, isAcknowledgement } from '../acks/restart.ts';
import { CdxWriter, readCdxRecord, readNextCdxRecord } from '../cdx/index.ts';
import { SKIPPED_EVENT_CODE } from '../commit.ts';
import { toArtifactError } from '../handler.ts';
import { readAll } from '../read-all.ts';
import { chunkOf } from '../receive/chunk-artifacts.ts';
import { sniffEditype } from '../sniff.ts';
import type { StageContext, StageOutcome } from '../types.ts';
import { firstFileId, keptEvents } from './attempts.ts';
import { findInboundLeg, GrammarLookup, type InboundLeg } from './config.ts';
import { recordControlNumbers } from './control-numbers.ts';
import { parseRange } from './document.ts';
import { type IssueError, issueError } from './issues.ts';
import { type DocumentPlan, type EnvelopeIdentifiers, isEdi } from './plan.ts';
import {
  appendTree,
  cdxPayload,
  closeSteps,
  IssueObject,
  mergeOutcomes,
  type OutboundDocument,
  type ProcessContext,
  type ProcessStep,
  planFile,
  processPrefix,
  recordRef,
  registry,
  type StepOutcome,
  type StoredGrammar,
} from './stage.ts';

/** What the steps need to know of a document, however it was read. */
interface Source extends Pick<OutboundDocument, 'leg' | 'parentId'> {
  readonly tree: Node;
  readonly grammar: EffectiveGrammar;
  readonly identifiers: EnvelopeIdentifiers;
  /** The received file holds this document alone. */
  readonly single: boolean;
  /** Set by a document that was parsed again. */
  readonly fields?: ArtifactFields;
  readonly error?: IssueError | undefined;
  /** A control number that another file used, under policy `error`. */
  readonly duplicate?: ArtifactError | undefined;
  readonly events?: NewArtifactEvent[];
}

/**
 * Runs one retried document from its failed stage with the current configuration (section 8 "Run
 * modes"). A document that parsed before keeps its stored tree. SPEC-Q-279: one that failed to parse
 * is at stage `received` and is parsed again, because its stored tree is not complete.
 *
 * New records go into an object of this document and this run: the chunk object is write-once.
 */
export async function runDocument(
  context: StageContext,
  starts: readonly ProcessStep[],
): Promise<StageOutcome> {
  const { artifact, config } = context;
  const { id } = artifact;
  const file = await fileOf(context);
  const inbound = findInboundLeg(config, file.channelId);
  const validateFields = createFieldValidator({ codeLists: codeListLookup(config.codeLists) });
  const parseAgain = artifact.stage === 'received';
  const source =
    artifact.stage === 'translated'
      ? await outputSource(context, file, validateFields)
      : await inboundSource(context, file, inbound, validateFields);
  const { tree, grammar, identifiers, single, error, duplicate, leg, parentId } = source;
  const failed = error !== undefined || duplicate !== undefined;

  const prefix = `${processPrefix(file)}/${id}/${artifact.runId}`;
  const cdx = new CdxWriter();
  const issues = new IssueObject(prefix, id);
  const record = parseAgain ? appendTree(cdx, id, tree, failed, grammar) : undefined;
  const failure = error === undefined ? duplicate && (() => duplicate) : issues.add(id, error);

  const settles: Awaited<ReturnType<ReturnType<ProcessStep>['run']>>[] = [];
  if (!failed) {
    const document: NewArtifact = {
      ...artifact,
      ...source.fields,
      stage: parseAgain ? 'parsed' : artifact.stage,
    };
    const isOutbound = artifact.stage === 'translated' || inbound.route.mode === 'passthrough';
    const outbound: OutboundDocument[] = isOutbound
      ? [
          {
            artifact: document,
            tree,
            grammar,
            ...(leg === undefined ? {} : { leg }),
            ...(parentId === undefined ? {} : { parentId }),
          },
        ]
      : [];
    const shared: ProcessContext = {
      stage: context,
      file,
      single,
      retryRunId: artifact.runId,
      cdx,
      issues,
      validateFields,
      codecs: registry,
    };
    const steps = starts.map((start) => start(shared));
    try {
      const parsed = { artifact: document, tree, grammar, inbound, identifiers };
      for (const step of steps) settles.push(await step.run(parsed, outbound));
    } finally {
      await closeSteps(steps, context);
    }
  }

  const key = `${prefix}.cdx`;
  const object = cdx.finish();
  const issuePayloads = issues.finish();
  const ref = (n: number) => recordRef(key, object.records[n]);
  const outcomes = settles.map((settle) => settle(ref));
  const { status, ...fields }: NonNullable<StepOutcome['document']> = Object.assign(
    {},
    ...outcomes.map((o) => o.document),
  );
  const base: StageOutcome = {
    payloads: [
      ...(object.records.length === 0 ? [] : [cdxPayload(key, id, object)]),
      ...issuePayloads,
    ],
    fields: {
      ...source.fields,
      ...(record === undefined ? {} : { tree: ref(record) }),
      ...fields,
    },
    ...(parseAgain ? { stage: 'parsed' as const } : {}),
    events: source.events ?? [],
  };
  if (failure !== undefined) return { ...base, status: 'error', error: failure() };

  const { childResults = [], ...merged } = mergeOutcomes(outcomes);
  const own = childResults.find((c) => c.artifactId === id);
  if (own?.status === 'error') return { ...base, status: 'error', error: own.error };
  if (own?.status === 'discarded') {
    const at = context.clock.now().toISOString();
    const event = { at, level: 'info', code: SKIPPED_EVENT_CODE, message: own.reason } as const;
    return { ...base, status: 'discarded', events: [...(base.events ?? []), event] };
  }
  if (status !== 'ok' && !outcomes.some((o) => o.finished?.includes(id))) {
    // Until WP-306b no step takes the document, and `ok` would lose it.
    throw new SpurError('CONFIG_INVALID', 'The outbound leg has a merge policy other than none');
  }
  return {
    ...base,
    ...merged,
    payloads: [...(base.payloads ?? []), ...(merged.payloads ?? [])],
    childResults,
    events: [
      ...(base.events ?? []),
      ...(await keptEvents(context, merged.children)),
      ...(merged.events ?? []),
    ],
  };
}

/** The received file a document came from: not a chunk of it, and not the document's own parent. */
async function fileOf({ artifact, adapters }: StageContext): Promise<Artifact> {
  let current: Artifact | null = artifact;
  do {
    const parentId: string | undefined = current.parentIds[0];
    current =
      parentId === undefined
        ? null
        : await adapters.tracking.getArtifact(artifact.tenantId, parentId);
    if (current === null) {
      throw new SpurError('NOT_FOUND', 'The document has no received file');
    }
  } while (current.kind !== 'file' || chunkOf(current) !== undefined);
  return current;
}

async function storedTree({ artifact, adapters }: StageContext): Promise<Node> {
  if (artifact.tree === undefined) {
    throw new SpurError('NOT_FOUND', 'The document has no stored tree');
  }
  return (await readCdxRecord(adapters.blobs, artifact.tree)) as Node;
}

const storedGrammarSchema = z
  .object({
    grammar: z.object({ messageType: z.string().min(1), version: z.number().int().positive() }),
  })
  .strict();

/**
 * SPEC-Q-540: the grammar the document's stored tree was checked with, from the record written
 * right after the tree (`appendGrammar`). Undefined for a tree stored before WP-324.
 */
async function storedGrammar({
  artifact,
  adapters,
}: StageContext): Promise<StoredGrammar | undefined> {
  if (artifact.tree === undefined) return undefined;
  const next = await readNextCdxRecord(adapters.blobs, artifact.tree);
  if (next?.entry.kind !== 'output' || next.entry.artifactId !== artifact.id) return undefined;
  const parsed = storedGrammarSchema.safeParse(next.body);
  return parsed.success ? parsed.data.grammar : undefined;
}

/**
 * The grammar a retried document is written with (SPEC-Q-540, as the flush's `memberGrammar`): the
 * name and version stored with its tree; when the snapshot no longer holds that version, the newest
 * grammar of the name. A document stored before WP-324 names no grammar: it gets the one its message
 * type names, then for EDIFACT and X12 the one the envelope lookup finds for that type. The caller
 * checks the tree against the grammar again (SPEC-Q-282 point 5).
 */
export function documentGrammar(
  grammars: GrammarLookup,
  editype: Editype,
  messageType: string | undefined,
  named: StoredGrammar | undefined,
): EffectiveGrammar {
  if (named !== undefined) {
    return (
      grammars.at(editype, named.messageType, named.version) ??
      grammars.get(editype, named.messageType)
    );
  }
  const own = messageType === undefined ? undefined : grammars.find(editype, messageType);
  if (own !== undefined) return own;
  if (messageType !== undefined && (editype === 'edifact' || editype === 'x12')) {
    return grammars.forEnvelope(editype, { type: messageType, version: undefined });
  }
  return grammars.get(editype, messageType);
}

async function outputSource(
  context: StageContext,
  file: Artifact,
  validateFields: ProcessContext['validateFields'],
): Promise<Source> {
  const { artifact, adapters, config } = context;
  const { editype, messageType } = artifact;
  if (editype === undefined) throw new SpurError('INTERNAL', 'The document has no editype');
  const tree = await storedTree(context);
  const grammars = new GrammarLookup(config);
  let sending: Pick<OutboundDocument, 'grammar' | 'leg' | 'parentId'>;
  if (isAcknowledgement(artifact, file)) {
    if (file.blob === undefined) throw new SpurError('NOT_FOUND', 'The file has no stored bytes');
    const bytes = await readAll(await adapters.blobs.get(file.blob.key));
    sending = acknowledgementSource(artifact, file, bytes, config, grammars);
  } else {
    // SPEC-Q-540
    const named = await storedGrammar(context);
    sending = { grammar: documentGrammar(grammars, editype, messageType, named) };
  }
  // The grammar may have changed since the tree was checked.
  const error = issueError(validateFields(tree, sending.grammar, { mode: 'serialize' }));
  return { ...sending, tree, identifiers: {}, single: false, error };
}

/** The envelope is read again: the item does not hold the identifiers a mapping can see. */
async function inboundSource(
  context: StageContext,
  file: Artifact,
  { route, leg }: InboundLeg,
  validateFields: ProcessContext['validateFields'],
): Promise<Source> {
  const { artifact, adapters, config } = context;
  const { blob } = artifact;
  if (file.blob === undefined || blob?.offset === undefined || blob.length === undefined) {
    throw new SpurError('NOT_FOUND', 'The document has no stored bytes');
  }
  const range = { start: blob.offset, end: blob.offset + blob.length };
  const bytes = await readAll(await adapters.blobs.get(file.blob.key));
  const editype = leg.editype ?? sniffEditype(bytes);
  if (editype === undefined) {
    throw new SpurError('CONFIG_INVALID', 'The inbound leg names no editype and none is detected');
  }
  const input = { bytes, chunk: range, leg, config, grammars: new GrammarLookup(config), registry };
  const plan = planFile(input, editype);
  const found = 'issues' in plan ? undefined : plan.documents.find((d) => sameRange(d, range));
  if ('issues' in plan || found === undefined) {
    throw new SpurError(
      'CONFIG_INVALID',
      'The current configuration splits the file in another way; reprocess the file',
    );
  }
  const { single } = plan;
  const { identifiers = {} } = found;
  if (artifact.stage !== 'received') {
    // SPEC-Q-540: the stored tree goes on with the grammar it was checked with. Without a record of
    // it, from before WP-324, with the grammar the file's plan finds now.
    const named = await storedGrammar(context);
    const grammar =
      named === undefined
        ? found.grammar
        : documentGrammar(input.grammars, editype, found.grammar.grammar.messageType, named);
    return { tree: await storedTree(context), grammar, identifiers, single };
  }
  const { grammar } = found;
  const { tree, issues } = parseRange(bytes, found, registry, validateFields);
  const { messageType } = grammar.grammar;
  // The policy may have changed. The file's own numbers are no repeats (Q-278).
  const recorded = isEdi(editype)
    ? await recordControlNumbers(context, editype, await firstFileId(context, file), [found])
    : undefined;
  const duplicate = recorded?.errors.get(0);
  return {
    tree,
    grammar,
    identifiers,
    single,
    fields: { ...found.fields, editype, messageType, routeId: route.id },
    error: issueError(issues),
    duplicate: duplicate && toArtifactError(duplicate),
    events: recorded?.events ?? [],
  };
}

const sameRange = ({ range }: DocumentPlan, { start, end }: DocumentPlan['range']): boolean =>
  range.start === start && range.end === end;
