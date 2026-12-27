import {
  childId,
  type HookReference,
  isSpurError,
  type MergePolicy,
  mergeBatchCap,
  SpurError,
} from '@spur/domain';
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
import { type FileMember, type FileRole, fileGroups, orderFile } from './files.ts';
import { chooseOutboundLeg } from './leg.ts';
import { nameId } from './merge.ts';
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
import {
  type TradacomsSettings,
  writeEdifact,
  writeIdoc,
  writeTa1,
  writeTradacoms,
  writeX12,
} from './write.ts';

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

  run(parsed: ParsedDocument, outbound: OutboundDocument[]): Promise<Settle> {
    const { artifact, inbound, index = 0 } = parsed;
    return this.send(inbound.route, outbound, { documentId: artifact.id, index });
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

  /**
   * Envelopes the outbound documents of one translated input. TRADACOMS documents form a file
   * group per receiving partner and test flag, and each group is one file (WP-703b, Q-895).
   */
  async send(
    route: CompiledRoute,
    outbound: readonly OutboundDocument[],
    source?: FileSource,
  ): Promise<Settle> {
    const settles: Settle[] = [];
    const tradacoms: Indexed[] = [];
    for (const [index, doc] of outbound.entries()) {
      if (doc.grammar.grammar.editype === 'tradacoms') tradacoms.push({ doc, index });
      else settles.push(await this.#document(route, doc));
    }
    // Q-904: grouped by partner and test flag; `#files` refuses a group on several legs.
    const groups = fileGroups(tradacoms, ({ doc: { artifact } }) =>
      JSON.stringify([artifact.toPartnerId ?? null, artifact.test ?? false]),
    );
    for (const { key, items } of groups) {
      const first = items[0]?.doc.artifact.id ?? '';
      const group = nameId(JSON.stringify(['tradacoms-file', source?.documentId ?? first, key]));
      settles.push(await this.#files(route, items, { group, source }));
    }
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
    if (leg === undefined) return noLeg(route, artifact);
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

  #file(route: CompiledRoute, doc: OutboundDocument, leg: CompiledOutboundLeg): Promise<Settle> {
    return this.#envelope(route, doc, leg).then((envelope) => this.#write([doc], leg, envelope));
  }

  /**
   * One outbound file for the documents, in this order, and its deliver job. The file is the child
   * of the first document; the others link to it.
   */
  async #write(
    docs: readonly OutboundDocument[],
    leg: CompiledOutboundLeg,
    envelope: Envelope,
  ): Promise<Settle> {
    const { stage, file: source, single, retryRunId, issues } = this.#context;
    const { tenantId } = stage.job;
    const [doc] = docs as [OutboundDocument];
    const { artifact } = doc;
    // Written once without numbers of its own, so that a rejected document uses none up.
    let written = envelope.write(TRIAL_NUMBERS);
    const rejected = issueError(written.issues);
    if (rejected !== undefined) {
      const error = { ...rejected.error, code: 'SERIALIZE_INVALID' as const };
      return all(
        docs.map((d) => fail(d.artifact, issues.add(d.artifact.id, { ...rejected, error }))),
      );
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
      // The first parent written is the one the file records; the others only link to it.
      children: [doc.parentId ?? [], ...docs.map((d) => d.artifact.id)]
        .flat()
        .map((parentId) => ({ parentId, artifacts: [file] })),
      jobs: [{ queue: 'deliver', artifactId: id, stage: 'enveloped' }],
      finished: docs.map((d) => d.artifact.id),
    });
  }

  /** Serializes the document for its merge batch; the flush job numbers and wraps it. */
  async #merge(
    route: CompiledRoute,
    doc: OutboundDocument,
    leg: CompiledOutboundLeg,
  ): Promise<Settle> {
    const { issues } = this.#context;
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
    // EDI keeps the tree: the flush writes every document into one interchange with its numbers.
    const body: MergedRecord = enveloped
      ? treeRecord(doc)
      : { base64: Buffer.from(written.bytes).toString('base64') };
    const merge = this.#mergeWrite(doc, leg, policy, size, envelope.test, body);
    return (ref) => ({ merges: [merge(ref)], finished: [artifact.id] });
  }

  /** Appends the document's `output` record and returns its merge write. */
  #mergeWrite(
    { artifact }: OutboundDocument,
    leg: CompiledOutboundLeg,
    policy: Exclude<MergePolicy, { kind: 'none' }>,
    size: number,
    test: boolean,
    body: MergedRecord,
    group?: string,
  ): (ref: RecordRef) => MergeWrite {
    const record = this.#context.cdx.append('output', artifact.id, body);
    const { editype, messageType, toPartnerId, fromPartnerId, routeId } = artifact;
    if (editype === undefined)
      throw new SpurError('INTERNAL', 'An outbound document has an editype');
    const merge: Omit<MergeWrite, 'ref'> = {
      documentId: artifact.id,
      size,
      leg: { id: leg.id, channelId: leg.channelId, mergePolicy: policy },
      file: {
        editype,
        test,
        ...(messageType === undefined ? {} : { messageType }),
        ...(toPartnerId === undefined ? {} : { toPartnerId }),
        ...(fromPartnerId === undefined ? {} : { fromPartnerId }),
        ...(routeId === undefined ? {} : { routeId }),
      },
      ...(group === undefined ? {} : { group }),
    };
    return (ref) => ({ ...merge, ref: ref(record) });
  }

  /**
   * One TRADACOMS file group (WP-703b, Q-895 option A): every member must pick the same leg; the
   * group is ordered and checked against the profile's `file` setting before any number is taken,
   * then written as one transmission (merge `none`) or joins a merge batch as a unit.
   */
  async #files(
    route: CompiledRoute,
    members: readonly Indexed[],
    { group, source }: { group: string; source: FileSource | undefined },
  ): Promise<Settle> {
    const docs = members.map((m) => m.doc);
    const legs: (CompiledOutboundLeg | undefined)[] = [];
    try {
      for (const doc of docs) legs.push(await this.#leg(route, doc));
    } catch (cause) {
      return all(docs.map((d) => this.#failed(d.artifact, cause)));
    }
    const ids = [...new Set(legs.map((l) => l?.id ?? null))];
    const [leg] = legs;
    if (ids.length > 1 || leg === undefined) {
      if (ids.length === 1) return all(docs.map((d) => noLeg(route, d.artifact)));
      // Q-895: one file cannot leave by two legs.
      return all(
        docs.map((d) =>
          fail(d.artifact, () => ({
            code: 'CONFIG_INVALID',
            message: 'The documents of one TRADACOMS file select different outbound legs',
            details: { legs: ids },
          })),
        ),
      );
    }
    try {
      const { toPartnerId } = docs[0]?.artifact ?? {};
      if (toPartnerId === undefined) {
        throw new SpurError('PARTNER_UNKNOWN', 'An EDI document needs a receiving partner');
      }
      const settings = envelopeSettings(this.#context.stage.config, leg, 'tradacoms', toPartnerId);
      if (settings.editype !== 'tradacoms')
        throw new SpurError('INTERNAL', 'Wrong profile editype');
      const { members: ordered, problem } = orderFile(
        members,
        (m) => m.doc.artifact.messageType ?? '',
        settings.file,
      );
      if (problem !== undefined) {
        // Q-895 point 6: no incomplete file is sent or merged, and no number is taken for it.
        const message = `The TRADACOMS file has ${problem.problem === 'missing' ? 'no' : 'more than one'} message of type ${problem.messageType}`;
        return all(
          docs.map((d) =>
            fail(d.artifact, () => ({
              code: 'SERIALIZE_INVALID',
              message,
              details: { ...problem },
            })),
          ),
        );
      }
      const policy = leg.mergePolicy;
      if (policy.kind === 'none') {
        const inOrder = ordered.map((m) => m.item.doc);
        // SPEC-Q-274: point 6. The time the inbound file arrived, so a re-run gives the same bytes.
        const at = new Date(this.#context.file.createdAt);
        // WP-703: STX element 5 from `ctl:tradacoms:transmission:<partnerId>`; no override hook and
        // no test indicator (Q-741 point 3).
        return await this.#write(inOrder, leg, {
          numbered: {
            standard: 'tradacoms',
            partnerId: toPartnerId,
            limits: controlLimits(settings),
          },
          test: docs[0]?.artifact.test ?? false,
          write: ({ transmission }) => writeTradacoms(inOrder, settings, transmission, { at }),
        });
      }
      return this.#mergeFile(ordered, leg, policy, settings, { group, source });
    } catch (cause) {
      return all(docs.map((d) => this.#failed(d.artifact, cause)));
    }
  }

  /**
   * A TRADACOMS file group for its merge batch (WP-703b, Q-895 point 5): each member is checked
   * as for a file of its own, the group must fit the batch caps on its own (CR-040), and each
   * member's record carries the group, its role and place, and the group's source order.
   */
  #mergeFile(
    ordered: readonly FileMember<Indexed>[],
    leg: CompiledOutboundLeg,
    policy: Exclude<MergePolicy, { kind: 'none' }>,
    settings: TradacomsSettings,
    { group, source }: { group: string; source: FileSource | undefined },
  ): Settle {
    const { issues, file } = this.#context;
    const docs = ordered.map((m) => m.item.doc);
    const at = new Date(file.createdAt);
    const sizes: number[] = [];
    for (const doc of docs) {
      // The same check as for a file of its own, so that a rejected document never joins a batch.
      const written = writeTradacoms([doc], settings, TRIAL_NUMBERS.transmission, { at });
      const rejected = issueError(written.issues);
      if (rejected !== undefined) {
        const error = { ...rejected.error, code: 'SERIALIZE_INVALID' as const };
        const own = issues.add(doc.artifact.id, { ...rejected, error });
        // Q-895: the rest of the file would be incomplete, so it fails too.
        return all(
          docs.map((d) =>
            d === doc
              ? fail(d.artifact, own)
              : fail(d.artifact, () => ({
                  code: 'SERIALIZE_INVALID',
                  message: 'Another message of the TRADACOMS file was refused',
                  details: { documentId: doc.artifact.id },
                })),
          ),
        );
      }
      sizes.push(written.bytes.length);
    }
    const size = sizes.reduce((a, b) => a + b, 0);
    const { maxBytes, maxDocuments } = mergeBatchCap(policy);
    if (size > maxBytes || docs.length > maxDocuments) {
      // CR-040 section 1: a file that no batch can hold never joins one.
      return all(
        docs.map((d) =>
          fail(d.artifact, () => ({
            code: 'FILE_TOO_LARGE',
            message: 'The TRADACOMS file is larger than the merge batch cap',
            details: { size, maxBytes, documents: docs.length, maxDocuments, legId: leg.id },
          })),
        ),
      );
    }
    const sort = { createdAt: file.createdAt, fileId: file.id, document: source?.index ?? 0 };
    const test = docs[0]?.artifact.test ?? false;
    const merges = ordered.map(({ item: { doc }, role, index, order }, i) => {
      const body: MergedRecord = {
        ...treeRecord(doc),
        file: { group, size: docs.length, role, index, order, sort },
      };
      return this.#mergeWrite(doc, leg, policy, sizes[i] ?? 0, test, body, group);
    });
    return (ref) => ({
      merges: merges.map((merge) => merge(ref)),
      finished: docs.map((d) => d.artifact.id),
    });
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
      // WP-703b: TRADACOMS documents are enveloped as file groups (`#files`).
      throw new SpurError('INTERNAL', 'A TRADACOMS document is enveloped with its file');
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
  | { tree: Node; grammar: { messageType: string; version: number }; file?: MergedFile }
  | { base64: string };

/**
 * What a TRADACOMS member's record says about its file (WP-703b, Q-895 point 5): the group, how
 * many documents it has, the member's role, output index and place in the file, and the group's
 * source order (inbound file creation time, inbound file id, input document index). The record is
 * the engine's own; the merge member port does not change.
 */
export interface MergedFile {
  group: string;
  size: number;
  role: FileRole;
  index: number;
  order: number;
  sort: { createdAt: string; fileId: string; document: number };
}

/**
 * The tree with the name and version of the grammar it was written and checked with, which the
 * flush writes it with again: an acknowledgement's grammar is not the one named after its message
 * type.
 */
function treeRecord({ tree, grammar }: OutboundDocument) {
  const { messageType, version } = grammar.grammar;
  return { tree, grammar: { messageType, version } };
}

/** Where the outbound documents come from: the translated input and its index in its file. */
export interface FileSource {
  documentId: string;
  index: number;
}

/** An outbound document and its place among the outputs of its input. */
interface Indexed {
  doc: OutboundDocument;
  index: number;
}

function all(settles: readonly Settle[]): Settle {
  return (ref) => {
    const outcomes = settles.map((settle) => settle(ref));
    return { childResults: outcomes.flatMap((o) => o.childResults ?? []) };
  };
}

function noLeg(route: CompiledRoute, artifact: NewArtifact): Settle {
  const { editype, messageType, toPartnerId, test = false } = artifact;
  return fail(artifact, () => ({
    code: 'NO_OUTBOUND_LEG',
    message: 'No outbound leg of the route matches the document',
    details: { routeId: route.id, editype, messageType, toPartnerId: toPartnerId ?? null, test },
  }));
}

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
