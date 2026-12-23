import { childId, isSpurError, SpurError } from '@spur/domain';
import type { Node } from '@spur/edi-core';
import type {
  ArtifactError,
  CompiledMappingBundle,
  ScriptInput,
  ScriptLimits,
  ScriptOutcome,
  ScriptPartnerInfo,
  ScriptResult,
  ScriptSession,
  SideEffects,
} from '@spur/ports';
import { createScriptHost, LIB_PREFIX } from '@spur/script-runtime';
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
import { JobReads } from './reads.ts';
import { type SnapshotIndex, SnapshotIndexes } from './snapshot.ts';

/** REQ-SCR-003, per document. */
const DEFAULT_LIMITS: ScriptLimits = {
  memoryBytes: 64 * 1024 * 1024,
  cpuMillis: 5_000,
  stackBytes: 1024 * 1024,
  maxOutputDocuments: 10_000,
  maxChainDepth: 5,
  maxStateWrites: 1_000,
};

/** Q-248: well below the 10 s after which the runtime stops waiting for a read. */
const READ_TIMEOUT_MILLIS = 5_000;

/** REQ-ENG-005: what one document may commit, in the items `commitSideEffects` counts. */
const MAX_SIDE_EFFECT_ITEMS = 100;

/** Longest text of a mapping (reason, message, reference) that goes on an item. */
const MAX_TEXT = 1_000;

export interface TranslateOptions {
  limits?: ScriptLimits;
  /** How long one counter or state read of a mapping may take. */
  readTimeoutMillis?: number;
}

/**
 * Translate (REQ-ENG-030..038): runs each parsed document through the mapping its rule names. The
 * outputs are records of the job's chunk object and outbound `document` artifacts.
 */
export function createTranslateStep(options: TranslateOptions = {}): ProcessStep {
  const indexes = new SnapshotIndexes();
  return (context) => new TranslateStep(context, indexes, options);
}

type Settle = (ref: RecordRef) => StepOutcome;

class TranslateStep implements DocumentStep {
  readonly #context: ProcessContext;
  readonly #indexes: SnapshotIndexes;
  readonly #limits: ScriptLimits;
  readonly #reads: JobReads;
  #session: ScriptSession | undefined;
  #translated = 0;

  constructor(context: ProcessContext, indexes: SnapshotIndexes, options: TranslateOptions) {
    this.#context = context;
    this.#indexes = indexes;
    this.#limits = options.limits ?? DEFAULT_LIMITS;
    this.#reads = new JobReads(
      context.stage.adapters.tracking,
      options.readTimeoutMillis ?? READ_TIMEOUT_MILLIS,
    );
  }

  async run(document: ParsedDocument, outbound: OutboundDocument[]): Promise<Settle> {
    // Passthrough routes skip translation (section 8 stage 2).
    if (document.inbound.route.mode === 'passthrough') return () => ({});
    const { adapters, config, clock, metrics, log } = this.#context.stage;
    const index = this.#indexes.get(adapters.configSnapshots, config);
    const bundle = findBundle(document, index);
    if ('error' in bundle) return fail(document, () => bundle.error);

    this.#session ??= await adapters.scripts.open(this.#limits);
    const startedAt = clock.now().getTime();
    let result: ScriptResult;
    try {
      result = await this.#session.run(
        { ...bundle, kind: 'mapping' },
        scriptInput(document, index),
        this.#host(document),
      );
    } catch (error) {
      log.warn('translate.run_failed', errorFields(error));
      return this.#runFailed(document, bundle, error);
    } finally {
      metrics.emit('MappingDurationMs', clock.now().getTime() - startedAt);
    }
    return this.#settle(document, bundle, index, result, outbound);
  }

  async close(): Promise<void> {
    const { metrics } = this.#context.stage;
    if (this.#translated > 0) metrics.emit('DocumentsTranslated', this.#translated);
    await this.#session?.close();
  }

  #host({ artifact }: ParsedDocument) {
    const { stage, file } = this.#context;
    return createScriptHost({
      tenantId: stage.job.tenantId,
      artifactId: artifact.id,
      config: stage.config,
      tracking: this.#reads,
      // SPEC-Q-270: the time the file was received. A re-run must give the same bytes (Q-257).
      clock: { now: () => new Date(file.createdAt) },
      logger: stage.log,
    });
  }

  /**
   * SPEC-Q-270: the sandbox or a store failed, not the mapping. The other documents still run. Then
   * a retryable error fails the job, so the queue delivers it again; on the last attempt only this
   * document ends in `error`.
   */
  #runFailed(document: ParsedDocument, bundle: CompiledMappingBundle, cause: unknown): Settle {
    const error = isSpurError(cause)
      ? cause
      : new SpurError('INTERNAL', 'The mapping run failed', { cause });
    if (error.retryable && !this.#context.stage.lastAttempt) {
      return () => {
        throw error;
      };
    }
    const failure = toArtifactError(error);
    const details = { ...failure.details, ...mappingDetails(bundle) };
    return fail(document, () => ({ ...failure, details }), bundle);
  }

  #settle(
    document: ParsedDocument,
    bundle: CompiledMappingBundle,
    index: SnapshotIndex,
    result: ScriptResult,
    outbound: OutboundDocument[],
  ): Settle {
    const { artifact } = document;
    const { outcome, sideEffects } = result;
    const { mappingVersionId } = bundle;
    if (outcome.kind === 'skip') {
      const reason = clip(outcome.reason) || 'Skipped by the mapping';
      return () => ({
        document: { mappingVersionId },
        childResults: [{ artifactId: artifact.id, stage: 'parsed', status: 'discarded', reason }],
      });
    }
    if (outcome.kind !== 'ok') {
      const error = outcomeError(outcome, bundle);
      return fail(document, () => error, bundle);
    }
    if (result.chained.length > 0) {
      // Until WP-305b: dropping the chained documents would lose data without a trace.
      return fail(
        document,
        () => ({
          code: 'MAPPING_ERROR',
          message: 'ctx.chain is not supported yet',
          details: mappingDetails(bundle),
        }),
        bundle,
      );
    }

    // SPEC-Q-271: refused here, so that the commit cannot fail the whole file over one document.
    const items = sideEffectItems(sideEffects);
    if (items > MAX_SIDE_EFFECT_ITEMS) {
      const error: ArtifactError = {
        code: 'MAPPING_LIMIT',
        message: `The mapping's counters and state writes need ${items} items; one document can commit ${MAX_SIDE_EFFECT_ITEMS}`,
        details: { ...mappingDetails(bundle), items, limit: MAX_SIDE_EFFECT_ITEMS },
      };
      return fail(document, () => error, bundle);
    }

    const outputs = this.#outputs(document, bundle, index, result);
    if (!Array.isArray(outputs)) return fail(document, outputs, bundle);
    // An output that does not fit the object fails the file: later trees would not fit either.
    const stored = outputs.map(({ artifact: output, tree }) => ({
      output,
      record: this.#context.cdx.append('output', output.id, tree),
    }));
    outbound.push(...outputs);
    this.#reads.add(sideEffects);
    this.#translated += 1;
    const businessRef = clip(result.businessRef);
    return (ref) => ({
      document: {
        status: 'ok',
        mappingVersionId,
        ...(businessRef === undefined ? {} : { businessRef }),
      },
      ...(stored.length > 0 && {
        children: [
          {
            parentId: artifact.id,
            artifacts: stored.map(({ output, record }) => ({ ...output, tree: ref(record) })),
          },
        ],
      }),
      ...(sideEffects.counters.length + sideEffects.state.length > 0 && {
        sideEffects: [{ artifactId: artifact.id, effects: sideEffects }],
      }),
    });
  }

  /** The outbound documents of a run, or the error of the first that is not valid. */
  #outputs(
    { artifact, inbound }: ParsedDocument,
    bundle: CompiledMappingBundle,
    index: SnapshotIndex,
    result: ScriptResult,
  ): OutboundDocument[] | (() => ArtifactError) {
    const { issues, validateFields } = this.#context;
    const outputs: OutboundDocument[] = [];
    for (const [at, document] of [...result.outputs, ...result.emitted].entries()) {
      const { editype, messageType, toPartner } = document;
      const details = { ...mappingDetails(bundle), output: at };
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

      const businessRef = clip(document.businessRef ?? result.businessRef);
      outputs.push({
        tree,
        grammar,
        artifact: {
          id: childId(artifact.id, 'translated', at),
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
    return outputs;
  }
}

/** One item per state key and per counter call, and one per counter. */
const sideEffectItems = ({ counters, state }: SideEffects): number =>
  state.length + counters.length + new Set(counters.map((c) => c.key)).size;

/** The mapping version the document's rule names, or why there is none. */
function findBundle(
  { artifact, grammar }: ParsedDocument,
  index: SnapshotIndex,
): CompiledMappingBundle | { error: ArtifactError } {
  const { editype, messageType } = grammar.grammar;
  const { fromPartnerId, toPartnerId } = artifact;
  const found = index.resolve({
    fromEditype: editype,
    fromMessageType: messageType,
    ...(fromPartnerId === undefined ? {} : { fromPartnerId }),
    ...(toPartnerId === undefined ? {} : { toPartnerId }),
  });
  const details = { editype, messageType };
  if (found.errorCode === 'NO_TRANSLATION') {
    const message = 'No translation rule matches the document';
    return { error: { code: found.errorCode, message, details } };
  }
  if (found.errorCode === 'AMBIGUOUS_TRANSLATION') {
    const ruleIds = found.candidates.slice(0, 2).map((c) => c.rule.id);
    const message = 'Two translation rules match the document equally well';
    return { error: { code: found.errorCode, message, details: { ...details, ruleIds } } };
  }
  const { id: ruleId, mappingId, mappingVersionId } = found.rule;
  const bundle = index.bundles.get(mappingVersionId);
  if (bundle !== undefined) return bundle;
  return {
    error: {
      code: 'CONFIG_INVALID',
      message: 'The translation rule names a mapping version that is not in the snapshot',
      details: { ruleId, mappingId, versionId: mappingVersionId },
    },
  };
}

function scriptInput(document: ParsedDocument, index: SnapshotIndex): ScriptInput {
  const { artifact, grammar, inbound, identifiers, tree } = document;
  const { editype, messageType } = grammar.grammar;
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
    chainDepth: 0,
    // The id is a UUIDv5 of the file, so a re-run draws the same numbers (REQ-SCR-009).
    randomSeed: artifact.id,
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

/** Q-139: which mapping failed. */
const mappingDetails = ({ mappingId, mappingVersionId }: CompiledMappingBundle) => ({
  mappingId,
  versionId: mappingVersionId,
});

function outcomeError(
  outcome: Extract<ScriptOutcome, { kind: 'fail' | 'error' }>,
  bundle: CompiledMappingBundle,
): ArtifactError {
  const details = mappingDetails(bundle);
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
