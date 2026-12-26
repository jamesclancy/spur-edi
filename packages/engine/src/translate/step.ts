import { childId, isSpurError, MAX_SIDE_EFFECT_ITEMS, SpurError } from '@spur/domain';
import type { Node } from '@spur/edi-core';
import type {
  ArtifactError,
  CompiledMappingBundle,
  NewArtifact,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptOutcome,
  ScriptPartnerInfo,
  ScriptResult,
  ScriptSession,
} from '@spur/ports';
import { createScriptHost, LIB_PREFIX } from '@spur/script-runtime';
import { ACK_NOT_TRANSLATED_EVENT_CODE, readAcknowledgement } from '../acks/match.ts';
import { toArtifactError } from '../handler.ts';
import { errorFields } from '../logging.ts';
import { issueError } from '../parse/issues.ts';
import type {
  DocumentStep,
  OutboundDocument,
  ParsedDocument,
  ProcessContext,
  ProcessStep,
  RecordRef,
  StepOutcome,
} from '../parse/stage.ts';
import { appendGrammar } from '../parse/stage.ts';
import { ChainEffects, type ChainStep, chainDetails } from './chain.ts';
import { JobReads } from './reads.ts';
import { type SnapshotIndex, SnapshotIndexes } from './snapshot.ts';

/** REQ-SCR-003, per document. */
export const DEFAULT_LIMITS: ScriptLimits = {
  memoryBytes: 64 * 1024 * 1024,
  cpuMillis: 5_000,
  stackBytes: 1024 * 1024,
  maxOutputDocuments: 10_000,
  maxChainDepth: 5,
  maxStateWrites: 1_000,
};

/** Q-248: well below the 10 s after which the runtime stops waiting for a read. */
const READ_TIMEOUT_MILLIS = 5_000;

/** Longest text of a mapping (reason, message, reference) that goes on an item. */
const MAX_TEXT = 1_000;

export interface TranslateOptions {
  limits?: ScriptLimits;
  /** How long one counter or state read of a mapping may take. */
  readTimeoutMillis?: number;
}

/**
 * Translate (REQ-ENG-030..038): runs each parsed document through the mapping its rule names. The
 * outputs are records of the job's chunk object and outbound `document` artifacts. A document a
 * mapping chains runs through another mapping in the same pass and is not stored itself.
 */
export function createTranslateStep(options: TranslateOptions = {}): ProcessStep {
  const indexes = new SnapshotIndexes();
  return (context) => new TranslateStep(context, indexes, options);
}

type Settle = (ref: RecordRef) => StepOutcome;

/** An input document while its mapping, and the mappings it chains to, run. */
interface Translation {
  readonly document: ParsedDocument;
  readonly index: SnapshotIndex;
  readonly effects: ChainEffects;
  readonly outputs: OutboundDocument[];
  /** Documents of all runs so far, against `maxOutputDocuments`. */
  documents: number;
  /** Reason of the first `ctx.skip`. */
  skipped?: string;
  /** What the input's own mapping says about the input. */
  own?: Pick<NewArtifact, 'mappingVersionId' | 'businessRef'>;
}

/** The documents a step chained, or how the whole input document failed. */
type StepResult = ChainStep[] | Settle;

class TranslateStep implements DocumentStep {
  readonly #context: ProcessContext;
  readonly #indexes: SnapshotIndexes;
  readonly #limits: ScriptLimits;
  readonly #readTimeoutMillis: number;
  readonly #reads: JobReads;
  #session: ScriptSession | undefined;
  #translated = 0;

  constructor(context: ProcessContext, indexes: SnapshotIndexes, options: TranslateOptions) {
    this.#context = context;
    this.#indexes = indexes;
    this.#limits = options.limits ?? DEFAULT_LIMITS;
    this.#readTimeoutMillis = options.readTimeoutMillis ?? READ_TIMEOUT_MILLIS;
    this.#reads = new JobReads(context.stage.adapters.tracking, this.#readTimeoutMillis);
  }

  async run(document: ParsedDocument, outbound: OutboundDocument[]): Promise<Settle> {
    // Passthrough routes skip translation (section 8 stage 2).
    if (document.inbound.route.mode === 'passthrough') return () => ({});
    const { adapters, config } = this.#context.stage;
    const index = this.#indexes.get(adapters.configSnapshots, config);
    const effects = new ChainEffects(this.#reads, this.#readTimeoutMillis);
    const translation: Translation = { document, index, effects, outputs: [], documents: 0 };
    const { editype, messageType } = document.grammar.grammar;
    // Depth first, so that outputs keep the order in which the mappings made them.
    const steps: ChainStep[] = [
      { document: { editype, messageType, tree: document.tree }, path: [] },
    ];
    for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
      const chained = await this.#runStep(translation, step);
      if (!Array.isArray(chained)) return chained;
      steps.push(...chained.reverse());
    }
    return this.#finish(translation, outbound);
  }

  async #runStep(translation: Translation, step: ChainStep): Promise<StepResult> {
    const { document, index } = translation;
    const { adapters, clock, metrics, log } = this.#context.stage;
    const bundle = findBundle(document, step, index);
    if ('error' in bundle) {
      if (bundle.error.code === 'NO_TRANSLATION' && step.path.length === 0) {
        const skip = this.#skipAcknowledgement(document);
        if (skip !== undefined) return skip;
      }
      return fail(document, () => bundle.error, step.chainedBy);
    }

    this.#session ??= await adapters.scripts.open(this.#limits);
    const startedAt = clock.now().getTime();
    let result: ScriptResult;
    try {
      result = await this.#session.run(
        { ...bundle, kind: 'mapping' },
        scriptInput(document, step, index),
        this.#host(translation),
      );
    } catch (error) {
      log.warn('translate.run_failed', errorFields(error));
      return this.#runFailed(document, step, bundle, error);
    } finally {
      metrics.emit('MappingDurationMs', clock.now().getTime() - startedAt);
    }
    return this.#take(translation, step, bundle, result);
  }

  /**
   * Q-285 point 3: an inbound 997, 999 or CONTRL that no rule matches ends `ok` untranslated. It is
   * read from its own tree, so a document retried at stage `parsed`, where the match step does not
   * run, is recognised too.
   */
  #skipAcknowledgement({ artifact, tree, grammar }: ParsedDocument): Settle | undefined {
    const reading = readAcknowledgement(tree, grammar);
    if (reading === undefined) return undefined;
    const event = {
      at: this.#context.stage.clock.now().toISOString(),
      level: 'info',
      code: ACK_NOT_TRANSLATED_EVENT_CODE,
      message: `No translation rule matches the ${reading.type}, so it is not translated`,
      data: { messageType: reading.type },
    } as const;
    return () => ({
      document: { status: 'ok' },
      otherEvents: [{ artifactId: artifact.id, events: [event] }],
    });
  }

  async close(): Promise<void> {
    const { metrics } = this.#context.stage;
    if (this.#translated > 0) metrics.emit('DocumentsTranslated', this.#translated);
    await this.#session?.close();
  }

  #host({ document, effects }: Translation): ScriptHost {
    const { stage, file } = this.#context;
    const host = createScriptHost({
      tenantId: stage.job.tenantId,
      artifactId: document.artifact.id,
      config: stage.config,
      tracking: effects.reads,
      // SPEC-Q-270: the time the file was received. A re-run must give the same bytes (Q-257).
      clock: { now: () => new Date(file.createdAt) },
      logger: stage.log,
    });
    return effects.host(host);
  }

  /**
   * SPEC-Q-270: the sandbox or a store failed, not the mapping. The other documents still run. Then
   * a retryable error fails the job, so the queue delivers it again; on the last attempt only this
   * document ends in `error`.
   */
  #runFailed(
    document: ParsedDocument,
    step: ChainStep,
    bundle: CompiledMappingBundle,
    cause: unknown,
  ): Settle {
    const error = isSpurError(cause)
      ? cause
      : new SpurError('INTERNAL', 'The mapping run failed', { cause });
    if (error.retryable && !this.#context.stage.lastAttempt) {
      return () => {
        throw error;
      };
    }
    const failure = toArtifactError(error);
    const details = { ...failure.details, ...mappingDetails(bundle, step) };
    return fail(document, () => ({ ...failure, details }), bundle);
  }

  /** Adds what one run made to the translation. */
  #take(
    translation: Translation,
    step: ChainStep,
    bundle: CompiledMappingBundle,
    result: ScriptResult,
  ): StepResult {
    const { document, effects } = translation;
    const { outcome } = result;
    const businessRef = clip(result.businessRef);
    const isInput = step.path.length === 0;
    if (isInput) {
      translation.own = {
        mappingVersionId: bundle.mappingVersionId,
        ...(businessRef === undefined ? {} : { businessRef }),
      };
    }
    if (outcome.kind === 'skip') {
      // SPEC-Q-277: a skip drops this document and its side effects, not the rest of the chain.
      translation.skipped ??= clip(outcome.reason) || 'Skipped by the mapping';
      if (!isInput) {
        const { artifact } = document;
        const { log } = this.#context.stage;
        const at = { ...mappingDetails(bundle, step), artifactId: artifact.id };
        log.info('translate.chained_document_skipped', at);
      }
      return [];
    }
    if (outcome.kind !== 'ok') {
      const error = outcomeError(outcome, bundle, step);
      return fail(document, () => error, bundle);
    }

    const overLimit = (message: string, details: Record<string, unknown>): Settle => {
      const all = { ...mappingDetails(bundle, step), ...details };
      return fail(document, () => ({ code: 'MAPPING_LIMIT', message, details: all }), bundle);
    };
    // The runtime counts one run (Q-246). SPEC-Q-277: the budget is that of the input document, so
    // that a chain cannot multiply it at every hop.
    translation.documents += result.outputs.length + result.emitted.length + result.chained.length;
    const limit = this.#limits.maxOutputDocuments;
    if (translation.documents > limit) {
      return overLimit(
        `The mapping and those it is chained with made more than ${limit} documents (limit maxOutputDocuments)`,
        { limit },
      );
    }
    // CR-042 open point 7: `sys.` namespaces belong to Spur (`sys.schedules`, `sys.alerts`).
    const reserved = result.sideEffects.state.find((w) => w.namespace.startsWith('sys.'));
    if (reserved !== undefined) {
      const { namespace } = reserved;
      const details = { ...mappingDetails(bundle, step), namespace };
      const message = `The mapping wrote state in the reserved namespace ${namespace}`;
      return fail(document, () => ({ code: 'MAPPING_ERROR', message, details }), bundle);
    }
    effects.add(result.sideEffects);
    // REQ-SCR-003, REQ-ENG-005: the sandbox stops one run at 100 items; the documents of a chain
    // share the 100, so they are checked here, and the commit cannot fail the whole file.
    const { items } = effects;
    if (items > MAX_SIDE_EFFECT_ITEMS) {
      return overLimit(
        `The mapping's counters and state writes need ${items} items; one document can commit ${MAX_SIDE_EFFECT_ITEMS}`,
        { items, limit: MAX_SIDE_EFFECT_ITEMS },
      );
    }

    // SPEC-Q-277: without a reference of its own, a chained run has that of the run before it.
    const reference = businessRef ?? step.businessRef;
    const failure = this.#addOutputs(translation, step, bundle, result, reference);
    if (failure !== undefined) return fail(document, failure, bundle);
    // SPEC-Q-277: a chained document is not checked against its grammar; the final outputs are.
    return result.chained.map((chained, at) => ({
      document: chained,
      path: [...step.path, at],
      chainedBy: bundle,
      businessRef: reference,
    }));
  }

  /** Every run of the document succeeded or was skipped. */
  #finish(translation: Translation, outbound: OutboundDocument[]): Settle {
    const { document, effects, outputs, own, skipped } = translation;
    const { artifact } = document;
    if (skipped !== undefined && outputs.length === 0) {
      return () => ({
        document: { mappingVersionId: own?.mappingVersionId },
        childResults: [
          { artifactId: artifact.id, stage: 'parsed', status: 'discarded', reason: skipped },
        ],
      });
    }
    // An output that does not fit the object fails the file: later trees would not fit either.
    const { cdx } = this.#context;
    const stored = outputs.map(({ artifact: output, tree, grammar }) => {
      const record = cdx.append('output', output.id, tree);
      // SPEC-Q-540: a retry from `translated` writes the output with this grammar again.
      appendGrammar(cdx, output.id, grammar);
      return { output, record };
    });
    outbound.push(...outputs);
    const sideEffects = effects.all;
    this.#reads.add(sideEffects);
    this.#translated += 1;
    return (ref) => ({
      document: { status: 'ok', ...own },
      ...(stored.length > 0 && {
        children: [
          {
            parentId: artifact.id,
            artifacts: stored.map(({ output, record }) => ({ ...output, tree: ref(record) })),
          },
        ],
      }),
      ...(effects.items > 0 && {
        sideEffects: [{ artifactId: artifact.id, effects: sideEffects }],
      }),
    });
  }

  /** Adds the outbound documents of a run. Returns the error of the first that is not valid. */
  #addOutputs(
    { document: input, index, outputs }: Translation,
    step: ChainStep,
    bundle: CompiledMappingBundle,
    result: ScriptResult,
    reference: string | undefined,
  ): (() => ArtifactError) | undefined {
    const { artifact, inbound } = input;
    const { issues, validateFields } = this.#context;
    for (const [at, document] of [...result.outputs, ...result.emitted].entries()) {
      const { editype, messageType, toPartner } = document;
      const details = { ...mappingDetails(bundle, step), output: at };
      let toPartnerId = artifact.fromPartnerId;
      if (toPartner !== undefined) {
        toPartnerId = index.partnersByCode.get(toPartner)?.id;
        if (toPartnerId === undefined) {
          const message = 'No active partner has the code the mapping gave as toPartner';
          return () => ({ code: 'PARTNER_UNKNOWN', message, details });
        }
      }
      // The runtime has checked the shape of every tree (`parseTree`).
      const tree = document.tree as Node;
      let grammar: OutboundDocument['grammar'];
      let error: ReturnType<typeof issueError>;
      try {
        grammar = index.grammars.get(editype, messageType);
        error = issueError(validateFields(tree, grammar, { mode: 'serialize' }), details);
      } catch (cause) {
        if (!isSpurError(cause)) throw cause;
        const failure = toArtifactError(cause);
        return () => ({ ...failure, details: { ...failure.details, ...details } });
      }
      if (error !== undefined) return issues.add(artifact.id, error);

      const businessRef = clip(document.businessRef ?? reference);
      outputs.push({
        tree,
        grammar,
        artifact: {
          id: childId(artifact.id, 'translated', outputs.length),
          kind: 'document',
          direction: 'out',
          stage: 'translated',
          runId: artifact.runId,
          routeId: inbound.route.id,
          editype,
          messageType,
          mappingVersionId: bundle.mappingVersionId,
          test: artifact.test ?? false,
          ...(artifact.toPartnerId === undefined ? {} : { fromPartnerId: artifact.toPartnerId }),
          ...(toPartnerId === undefined ? {} : { toPartnerId }),
          ...(businessRef === undefined ? {} : { businessRef }),
        },
      });
    }
    return undefined;
  }
}

/** The mapping version the document's rule names, or why there is none. */
function findBundle(
  { artifact }: ParsedDocument,
  step: ChainStep,
  index: SnapshotIndex,
): CompiledMappingBundle | { error: ArtifactError } {
  const { editype, messageType, alt } = step.document;
  const { fromPartnerId, toPartnerId } = artifact;
  const found = index.resolve({
    fromEditype: editype,
    fromMessageType: messageType,
    ...(alt === undefined ? {} : { alt }),
    ...(fromPartnerId === undefined ? {} : { fromPartnerId }),
    ...(toPartnerId === undefined ? {} : { toPartnerId }),
  });
  const what = step.path.length === 0 ? 'document' : 'chained document';
  const details = {
    editype,
    messageType,
    ...(alt === undefined ? {} : { alt: clip(alt) }),
    ...chainDetails(step),
  };
  if (found.errorCode === 'NO_TRANSLATION') {
    const message = `No translation rule matches the ${what}`;
    return { error: { code: found.errorCode, message, details } };
  }
  if (found.errorCode === 'AMBIGUOUS_TRANSLATION') {
    const ruleIds = found.candidates.slice(0, 2).map((c) => c.rule.id);
    const message = `Two translation rules match the ${what} equally well`;
    return { error: { code: found.errorCode, message, details: { ...details, ruleIds } } };
  }
  const { id: ruleId, mappingId, mappingVersionId } = found.rule;
  const bundle = index.bundles.get(mappingVersionId);
  if (bundle !== undefined) return bundle;
  return {
    error: {
      code: 'CONFIG_INVALID',
      message: 'The translation rule names a mapping version that is not in the snapshot',
      details: { ruleId, mappingId, versionId: mappingVersionId, ...chainDetails(step) },
    },
  };
}

function scriptInput(
  { artifact, inbound, identifiers }: ParsedDocument,
  { document, path }: ChainStep,
  index: SnapshotIndex,
): ScriptInput {
  const { editype, messageType, tree } = document;
  return {
    artifactId: artifact.id,
    document: { editype, messageType, tree },
    context: {
      route: { code: inbound.route.code },
      partners: {
        from: partnerInfo(index, artifact.fromPartnerId),
        to: partnerInfo(index, artifact.toPartnerId),
      },
      envelope: {
        test: artifact.test ?? false,
        ...(artifact.controlRef === undefined ? {} : { controlRef: artifact.controlRef }),
        ...identifiers,
      },
    },
    chainDepth: path.length,
    // The id is a UUIDv5 of the file, so a re-run draws the same numbers (REQ-SCR-009). The path
    // gives every run of a chain its own.
    randomSeed: [artifact.id, ...path].join('/'),
  };
}

/** SPEC-Q-270: `ctx.partners` is never null, so an unknown partner has an empty code and name. */
function partnerInfo(index: SnapshotIndex, id: string | undefined): ScriptPartnerInfo {
  const partner = id === undefined ? undefined : index.partnersById.get(id);
  if (partner === undefined) return { code: '', name: '', attributes: {} };
  const { code, name, attributes } = partner;
  return { code, name, attributes };
}

function fail(
  { artifact }: ParsedDocument,
  error: () => ArtifactError,
  bundle?: CompiledMappingBundle,
): Settle {
  return () => ({
    // The console opens the failing mapping through the artifact's version (Q-139).
    ...(bundle && { document: { mappingVersionId: bundle.mappingVersionId } }),
    childResults: [{ artifactId: artifact.id, stage: 'parsed', status: 'error', error: error() }],
  });
}

/** Q-139: which mapping failed, and where in the chain. */
const mappingDetails = (
  { mappingId, mappingVersionId }: CompiledMappingBundle,
  step: ChainStep,
) => ({
  mappingId,
  versionId: mappingVersionId,
  ...chainDetails(step),
});

function outcomeError(
  outcome: Extract<ScriptOutcome, { kind: 'fail' | 'error' }>,
  bundle: CompiledMappingBundle,
  step: ChainStep,
): ArtifactError {
  const details = mappingDetails(bundle, step);
  const message = clip(outcome.message);
  if (outcome.kind === 'fail') {
    return { code: 'MAPPING_FAILED', message, tenantCode: clip(outcome.tenantCode), details };
  }
  const { code, location } = outcome;
  if (location === undefined) return { code, message, details };
  const { file, line, column } = location;
  if (file.startsWith(LIB_PREFIX)) {
    // `line` and `column` locate the mapping's own source, so a shared module goes in the text.
    return { code, message: `${message} (${file}:${line}:${column})`, details };
  }
  return { code, message, details: { ...details, line, column } };
}

function clip(text: string): string;
function clip(text: string | undefined): string | undefined;
function clip(text: string | undefined): string | undefined {
  return text?.slice(0, MAX_TEXT);
}
