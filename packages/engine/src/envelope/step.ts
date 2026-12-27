import { childId, type HookReference, isSpurError, mergeBatchCap, SpurError } from '@spur/domain';
import {
  createCodecRegistry,
  type Node,
  serializeDocument,
  type WriteResult,
} from '@spur/edi-core';
import type {
  ArtifactError,
  CompiledOutboundLeg,
  CompiledRoute,
  NewArtifact,
  ScriptDocument,
} from '@spur/ports';
import { TA1_GRAMMAR } from '../acks/x12.ts';
import { contentTypeOf } from '../content-types.ts';
import { toArtifactError } from '../handler.ts';
import { HookRunner, hookPartner, isHookError } from '../hooks/index.ts';
import { errorFields } from '../logging.ts';
import { issueError } from '../parse/issues.ts';
import { isEdi } from '../parse/plan.ts';
import type {
  DocumentStep,
  OutboundDocument,
  ParsedDocument,
  ProcessContext,
  ProcessStep,
  RecordRef,
  StepOutcome,
} from '../parse/stage.ts';
import type { MergeWrite } from '../types.ts';
import { chooseOutboundLeg } from './leg.ts';
import {
  allocateNumbers,
  type ControlLevel,
  type ControlLimits,
  type ControlNumbers,
  controlLimits,
  type EnvelopeStandard,
  recordGroupNumbers,
  STANDARD_LEVELS,
  TRIAL_NUMBERS,
} from './numbers.ts';
import { overrideSettings } from './override.ts';
import { PasswordCache } from './passwords.ts';
import { type EdiSettings, envelopeSettings } from './profile.ts';
import { writeEdifact, writeIdoc, writeTa1, writeTradacoms, writeX12 } from './write.ts';

const codecs = createCodecRegistry();

/**
 * Envelope (REQ-ENG-040..047). For merge policy `none` it writes each outbound document as a file of
 * its own, in an interchange for EDI, and sends its deliver job. For `per-run` and `window` it stores
 * the serialized document as an `output` record of the chunk object, and the commit adds it to its
 * merge batch (WP-306b); the flush job writes the file.
 */
export function createEnvelopeStep(): ProcessStep {
  return (context) => new EnvelopeStep(context);
}

type Settle = (ref: RecordRef) => StepOutcome;

/** How to write one document, before it has its numbers. */
interface Envelope {
  /** Absent for a format without an envelope. */
  readonly numbered?: {
    readonly standard: EnvelopeStandard;
    readonly partnerId: string;
    readonly levels?: readonly ControlLevel[];
    /** The profile's wrap-around limits (Q-274 point 2). */
    readonly limits: ControlLimits;
  };
  readonly test: boolean;
  write(numbers: ControlNumbers): WriteResult;
}

class EnvelopeStep implements DocumentStep {
  readonly #context: ProcessContext;
  readonly #passwords: PasswordCache;
  /** Runs the job's filter and override hooks in one script session, opened at the first. */
  #hooks: HookRunner | undefined;

  constructor(context: ProcessContext) {
    this.#context = context;
    this.#passwords = new PasswordCache(context.stage.adapters.secrets);
  }

  run({ inbound: { route } }: ParsedDocument, outbound: OutboundDocument[]): Promise<Settle> {
    return this.send(route, outbound);
  }

  #runner(): HookRunner {
    const { job, config, adapters, log } = this.#context.stage;
    this.#hooks ??= new HookRunner({ tenantId: job.tenantId, config, adapters, log });
    return this.#hooks;
  }

  async close(): Promise<void> {
    const hooks = this.#hooks;
    this.#hooks = undefined;
    await hooks?.close();
  }

  async send(route: CompiledRoute, outbound: readonly OutboundDocument[]): Promise<Settle> {
    const settles: Settle[] = [];
    for (const doc of outbound) settles.push(await this.#document(route, doc));
    return (ref) => {
      const outcomes = settles.map((settle) => settle(ref));
      return {
        payloads: outcomes.flatMap((o) => o.payloads ?? []),
        children: outcomes.flatMap((o) => o.children ?? []),
        childResults: outcomes.flatMap((o) => o.childResults ?? []),
        merges: outcomes.flatMap((o) => o.merges ?? []),
        jobs: outcomes.flatMap((o) => o.jobs ?? []),
        finished: outcomes.flatMap((o) => o.finished ?? []),
      };
    };
  }

  async #document(route: CompiledRoute, doc: OutboundDocument): Promise<Settle> {
    const { artifact } = doc;
    let leg: CompiledOutboundLeg | undefined;
    try {
      leg = await this.#leg(route, doc);
    } catch (cause) {
      return this.#failed(artifact, cause);
    }
    if (leg === undefined) {
      const { editype, messageType, toPartnerId, test = false } = artifact;
      return fail(artifact, () => ({
        code: 'NO_OUTBOUND_LEG',
        message: 'No outbound leg of the route matches the document',
        details: {
          routeId: route.id,
          editype,
          messageType,
          toPartnerId: toPartnerId ?? null,
          test,
        },
      }));
    }
    try {
      // A TA1 answers one interchange and is never merged. SPEC-Q-282: point 3.
      const merges = leg.mergePolicy.kind !== 'none' && doc.grammar !== TA1_GRAMMAR;
      return await (merges ? this.#merge(route, doc, leg) : this.#file(route, doc, leg));
    } catch (cause) {
      return this.#failed(artifact, cause);
    }
  }

  /** Fails only this document; a retryable error is thrown for the queue to deliver the job again. */
  #failed(artifact: NewArtifact, cause: unknown): Settle {
    const { stage } = this.#context;
    const error = isSpurError(cause)
      ? cause
      : new SpurError('INTERNAL', 'The document could not be enveloped', { cause });
    // As in translate (Q-270): the queue delivers the job again; after that only this one fails.
    if (error.retryable && !stage.lastAttempt) throw error;
    stage.log.warn('envelope.failed', errorFields(cause));
    return fail(artifact, () => {
      const failure = toArtifactError(error);
      // SPEC-Q-390: `ctx.fail` in a hook keeps the tenant's code.
      if (isHookError(error) && error.tenantCode !== undefined) {
        failure.tenantCode = error.tenantCode;
      }
      return failure;
    });
  }

  /**
   * The document's leg: the one it carries (an acknowledgement on its partner's leg, never filtered),
   * else the first by `seq` whose filters match and whose filter hook, if any, returns `true`
   * (section 8 stage 4, CR-030 decision 1). A failing hook throws its `HookError` (CR-030
   * decision 3, SPEC-Q-390); the document does not fall through to the next leg.
   */
  #leg(route: CompiledRoute, doc: OutboundDocument): Promise<CompiledOutboundLeg | undefined> {
    if (doc.leg !== undefined) return Promise.resolve(doc.leg);
    const { stage, file } = this.#context;
    const { config } = stage;
    const { artifact, tree } = doc;
    // As a mapping sees its input: the message type of the grammar (section 8 stage 2).
    const { editype, messageType } = doc.grammar.grammar;
    const document: ScriptDocument = { editype, messageType, tree };
    // Nothing is numbered yet, so no control reference, sender or receiver. The hook's clock is the
    // time the inbound file arrived, as for envelope dates, so a re-run decides the same way
    // (REQ-SCR-009, SPEC-Q-274 point 6).
    const at = file.createdAt;
    const context = {
      route: { code: route.code },
      partners: {
        from: hookPartner(config, artifact.fromPartnerId),
        to: hookPartner(config, artifact.toPartnerId),
      },
      envelope: { test: artifact.test ?? false },
    };
    return chooseOutboundLeg(route, artifact, config, (ref) =>
      this.#runner().run({
        ref,
        kind: 'routeFilter',
        document,
        context,
        clock: { now: () => new Date(at) },
        artifactId: artifact.id,
        // The document's id is a UUIDv5, so a re-run draws the same numbers (REQ-SCR-009).
        randomSeed: artifact.id,
      }),
    );
  }

  async #file(
    route: CompiledRoute,
    doc: OutboundDocument,
    leg: CompiledOutboundLeg,
  ): Promise<Settle> {
    const { stage, file: source, single, retryRunId, issues } = this.#context;
    const { tenantId } = stage.job;
    const { artifact } = doc;
    const envelope = await this.#envelope(route, doc, leg);
    // Written once without numbers of its own, so that a rejected document uses none up.
    let written = envelope.write(TRIAL_NUMBERS);
    const rejected = issueError(written.issues);
    if (rejected !== undefined) {
      const error = { ...rejected.error, code: 'SERIALIZE_INVALID' as const };
      return fail(artifact, issues.add(artifact.id, { ...rejected, error }));
    }

    const id = childId(artifact.id, 'enveloped', 0);
    let controlRef: string | undefined;
    if (envelope.numbered !== undefined) {
      const { standard, partnerId, levels, limits } = envelope.numbered;
      const { tracking } = stage.adapters;
      const numbers = await allocateNumbers(
        tracking,
        tenantId,
        standard,
        partnerId,
        id,
        levels,
        limits,
      );
      written = envelope.write(numbers);
      controlRef = numbers[STANDARD_LEVELS[standard][0]];
      if (standard === 'x12' && (levels ?? STANDARD_LEVELS.x12).includes('gs')) {
        await recordGroupNumbers(tracking, tenantId, partnerId, id, [numbers.gs]);
      }
    }

    const { bytes } = written;
    const day = source.createdAt.slice(0, 10).replaceAll('-', '/');
    // The id stays the last segment: deliver and the AS2 events read it from there.
    const folder = retryRunId === undefined ? day : `${day}/${retryRunId}`;
    const key = `t/${tenantId}/out/${folder}/${id}`;
    const { runId, routeId, editype, messageType, fromPartnerId, toPartnerId, businessRef } =
      artifact;
    // Q-267: a passthrough file sent on as one file keeps its name; deliver uses it when the channel
    // has no template. Of several, each would replace the one before it.
    const filename = single && artifact.direction === 'in' ? source.filename : undefined;
    const file: NewArtifact = {
      id,
      kind: 'file',
      direction: 'out',
      stage: 'enveloped',
      runId,
      channelId: leg.channelId,
      test: envelope.test,
      blob: { key, offset: 0, length: bytes.length },
      ...(routeId === undefined ? {} : { routeId }),
      ...(editype === undefined ? {} : { editype }),
      ...(messageType === undefined ? {} : { messageType }),
      ...(fromPartnerId === undefined ? {} : { fromPartnerId }),
      ...(toPartnerId === undefined ? {} : { toPartnerId }),
      ...(businessRef === undefined ? {} : { businessRef }),
      ...(controlRef === undefined ? {} : { controlRef }),
      ...(filename === undefined ? {} : { filename }),
    };
    const meta = { artifactId: id, contentType: contentTypeOf(editype) };
    return () => ({
      payloads: [{ key, body: bytes, meta }],
      // The first parent written is the one the file records; the other only links to it.
      children: [doc.parentId ?? [], artifact.id]
        .flat()
        .map((parentId) => ({ parentId, artifacts: [file] })),
      jobs: [{ queue: 'deliver', artifactId: id, stage: 'enveloped' }],
      finished: [artifact.id],
    });
  }

  /** Serializes the document for its merge batch; the flush job numbers and wraps it. */
  async #merge(
    route: CompiledRoute,
    doc: OutboundDocument,
    leg: CompiledOutboundLeg,
  ): Promise<Settle> {
    const { cdx, issues } = this.#context;
    const { artifact } = doc;
    const { editype } = doc.grammar.grammar;
    const policy = leg.mergePolicy;
    if (policy.kind === 'none') throw new SpurError('INTERNAL', 'The leg does not merge');
    const enveloped = isEdi(editype) || editype === 'tradacoms';
    if (!enveloped && editype !== 'json') {
      // SPEC-Q-282: point 2. Only JSON and the enveloped editypes have a form for several documents
      // in one file (Q-249); TRADACOMS since WP-703.
      throw new SpurError('CONFIG_INVALID', 'Documents of this editype cannot be merged', {
        details: { editype, legId: leg.id },
      });
    }
    const envelope = await this.#envelope(route, doc, leg);
    // The same check as for a file of its own, so that a rejected document never joins a batch.
    const written = envelope.write(TRIAL_NUMBERS);
    const rejected = issueError(written.issues);
    if (rejected !== undefined) {
      const error = { ...rejected.error, code: 'SERIALIZE_INVALID' as const };
      return fail(artifact, issues.add(artifact.id, { ...rejected, error }));
    }
    const size = written.bytes.length;
    const { maxBytes } = mergeBatchCap(policy);
    if (size > maxBytes) {
      // CR-040 section 1: a document that no batch can hold never joins one.
      return fail(artifact, () => ({
        code: 'FILE_TOO_LARGE',
        message: 'The serialized document is larger than the merge batch cap',
        details: { size, maxBytes, legId: leg.id },
      }));
    }
    // EDI and TRADACOMS keep the tree: the flush writes every document into one interchange with
    // its numbers.
    // It also names the grammar the document was written and checked with, which the flush writes
    // it with again: an acknowledgement's grammar is not the one named after its message type.
    const { messageType: grammarName, version } = doc.grammar.grammar;
    const body: MergedRecord = enveloped
      ? { tree: doc.tree, grammar: { messageType: grammarName, version } }
      : { base64: Buffer.from(written.bytes).toString('base64') };
    const record = cdx.append('output', artifact.id, body);
    const { messageType, toPartnerId, fromPartnerId, routeId } = artifact;
    const merge: Omit<MergeWrite, 'ref'> = {
      documentId: artifact.id,
      size,
      leg: { id: leg.id, channelId: leg.channelId, mergePolicy: policy },
      file: {
        editype,
        test: envelope.test,
        ...(messageType === undefined ? {} : { messageType }),
        ...(toPartnerId === undefined ? {} : { toPartnerId }),
        ...(fromPartnerId === undefined ? {} : { fromPartnerId }),
        ...(routeId === undefined ? {} : { routeId }),
      },
    };
    return (ref) => ({ merges: [{ ...merge, ref: ref(record) }], finished: [artifact.id] });
  }

  async #envelope(
    route: CompiledRoute,
    doc: OutboundDocument,
    leg: CompiledOutboundLeg,
  ): Promise<Envelope> {
    const { stage, file } = this.#context;
    const { toPartnerId, test = false } = doc.artifact;
    const { editype } = doc.grammar.grammar;
    if (!isEdi(editype) && editype !== 'idoc' && editype !== 'tradacoms') {
      return { test, write: () => serializeDocument(doc.tree, doc.grammar, { registry: codecs }) };
    }
    if (toPartnerId === undefined) {
      // SPEC-Q-274: point 5. Profiles and control numbers are kept per receiving partner.
      throw new SpurError('PARTNER_UNKNOWN', 'An EDI document needs a receiving partner');
    }
    const resolved = envelopeSettings(stage.config, leg, editype, toPartnerId);
    if (resolved.editype === 'idoc') {
      // WP-704: DOCNUM from `ctl:idoc:document:<partnerId>`; IDoc has no override hook or test flag.
      return {
        numbered: { standard: 'idoc', partnerId: toPartnerId, limits: controlLimits(resolved) },
        test,
        write: ({ document }) => writeIdoc(doc, resolved, document, codecs),
      };
    }
    // SPEC-Q-274: point 6. The time the inbound file arrived, so a re-run gives the same bytes.
    const at = new Date(file.createdAt);
    if (resolved.editype === 'tradacoms') {
      // WP-703: STX element 5 from `ctl:tradacoms:transmission:<partnerId>`; no override hook and
      // no test indicator (Q-741 point 3).
      return {
        numbered: {
          standard: 'tradacoms',
          partnerId: toPartnerId,
          limits: controlLimits(resolved),
        },
        test,
        write: ({ transmission }) =>
          writeTradacoms([doc], resolved, transmission, { at, registry: codecs }),
      };
    }
    let settings: EdiSettings = resolved;
    // SPEC-Q-388: a TA1 has its own writer and never runs the hook. Q-748: for a merging leg the
    // flush job runs it once per batch, so the document joins its batch without overrides.
    if (
      settings.overrideHook !== undefined &&
      doc.grammar !== TA1_GRAMMAR &&
      leg.mergePolicy.kind === 'none'
    ) {
      settings = await this.#override(route, doc, settings, settings.overrideHook, at);
    }
    const numbered = { standard: editype, partnerId: toPartnerId, limits: controlLimits(settings) };
    if (settings.editype === 'x12') {
      if (doc.grammar === TA1_GRAMMAR) {
        const levels = ['isa'] as const;
        return {
          numbered: { ...numbered, levels },
          test,
          write: (n) => writeTa1(doc, settings, n, { test, at }),
        };
      }
      return { numbered, test, write: (n) => writeX12(doc, settings, n, { test, at }) };
    }
    const edifact = forContrl(settings, doc);
    const passwords = await this.#passwords.edifact(edifact);
    // SPEC-Q-274: point 7. A test document never goes out as production.
    const testIndicator = edifact.testIndicator || test;
    const marked = { ...edifact, testIndicator };
    return {
      numbered,
      test: testIndicator,
      write: ({ unb, unh }) =>
        writeEdifact([{ ...doc, reference: unh }], marked, unb, { at, passwords }),
    };
  }

  /**
   * Runs the profile's override hook on the document (CR-030 decision 2, REQ-SCR-012), before any
   * number is allocated. The clock is the envelope time and the seed the document's id, so a re-run
   * gets the same values (REQ-SCR-009).
   */
  #override(
    route: CompiledRoute,
    doc: OutboundDocument,
    settings: EdiSettings,
    ref: HookReference,
    at: Date,
  ): Promise<EdiSettings> {
    const { config, log } = this.#context.stage;
    const { id, fromPartnerId, toPartnerId, test = false } = doc.artifact;
    const { grammar } = doc.grammar;
    return overrideSettings({
      runner: this.#runner(),
      config,
      log,
      settings,
      ref,
      // As a mapping sees its input: the message type of the grammar (section 8 stage 2).
      document: { editype: grammar.editype, messageType: grammar.messageType, tree: doc.tree },
      context: {
        route: { code: route.code },
        partners: {
          from: hookPartner(config, fromPartnerId),
          to: hookPartner(config, toPartnerId),
        },
        envelope: { test },
      },
      at,
      documentId: id,
    });
  }
}

/**
 * An `output` record of a document that waits in a merge batch: an EDI tree with the name and
 * version of its grammar, or the bytes of a document of another editype.
 */
type MergedRecord =
  { tree: Node; grammar: { messageType: string; version: number } } | { base64: string };

const fail =
  ({ id, stage }: NewArtifact, error: () => ArtifactError): Settle =>
  () => ({ childResults: [{ artifactId: id, stage, status: 'error', error: error() }] });

type EdifactProfile = Extract<ReturnType<typeof envelopeSettings>, { editype: 'edifact' }>;

/**
 * A CONTRL is never sent in a functional group, and nothing answers a CONTRL (R.1186 1.3, 1.3.7), so
 * its interchange has no UNG and asks for no acknowledgement.
 */
function forContrl(settings: EdifactProfile, { artifact }: OutboundDocument): EdifactProfile {
  if (artifact.messageType !== 'CONTRL') return settings;
  const { groups: _groups, acknowledgementRequest: _request, ...rest } = settings;
  return rest;
}
