import { type AcknowledgementSettings, childId, isSpurError } from '@spur/domain';
import type {
  ByteRange,
  DocumentBoundary,
  EdifactInterchangeInfo,
  InterchangeInfo,
  Issue,
  Node,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type {
  ArtifactError,
  CompiledConfig,
  CompiledOutboundLeg,
  CompiledRoute,
  NewArtifact,
  NewArtifactEvent,
} from '@spur/ports';
import { selectOutboundLeg } from '../envelope/leg.ts';
import { envelopeSettings } from '../envelope/profile.ts';
import { toArtifactError } from '../handler.ts';
import type { GrammarLookup, InboundLeg } from '../parse/config.ts';
import { mixesGroupsAndMessages } from '../parse/envelope.ts';
import { issueError } from '../parse/issues.ts';
import { type EnvelopeFacts, envelopeFacts, PartnerLookup } from '../parse/partners.ts';
import { type EdiEditype, unhIdentifier } from '../parse/plan.ts';
import type {
  DocumentStep,
  OutboundDocument,
  ProcessContext,
  RecordRef,
  StepOutcome,
} from '../parse/stage.ts';
import { appendGrammar } from '../parse/stage.ts';
import { contrlTree } from './contrl.ts';
import {
  type AckStatus,
  type DocumentAck,
  documentAck,
  issuesWithin,
  type ParseResult,
  unparsed,
  worst,
} from './results.ts';
import {
  element,
  groupAckTree,
  interchangeAckTree,
  TA1_GRAMMAR,
  unwritableTa1Field,
} from './x12.ts';

/** Code of the event that says an acknowledgement was due and could not be made. */
export const ACK_NOT_SENT_EVENT_CODE = 'ACK_NOT_SENT';

export interface AckInput {
  readonly context: ProcessContext;
  readonly inbound: InboundLeg;
  readonly editype: EdiEditype;
  readonly bytes: Uint8Array;
  readonly grammars: GrammarLookup;
  /** The chunk of the job, when it has one. */
  readonly chunk: (ByteRange & { readonly index: number }) | undefined;
  readonly interchanges: readonly InterchangeInfo[];
  /** What the job parsed, or the issues that failed the whole file. */
  readonly parsed: readonly ParseResult[] | { readonly failed: readonly Issue[] };
  /**
   * Parses the documents of other chunks in this range, for a group or interchange that spans
   * chunks. A document that cannot be read has no result.
   */
  parseAgain(range: ByteRange): readonly ParseResult[];
}

type Settle = (ref: RecordRef) => StepOutcome[];
type Made = { tree: Node; grammar: EffectiveGrammar; messageType: string };

/**
 * The acknowledgements of one process job (REQ-ACK-001, REQ-ACK-002), handed to the step that
 * sends them. Undefined when no step can send, or no partner asks for any.
 */
export async function acknowledge(
  input: AckInput,
  steps: readonly DocumentStep[],
): Promise<Settle> {
  const { config } = input.context.stage;
  const sender = steps.find((s) => s.send !== undefined);
  const asked = config.partners.some(
    ({ attributes: { acknowledgement: a } }) => a !== undefined && a.when !== 'never',
  );
  if (sender?.send === undefined || !asked) return () => [];
  const acks = new Acknowledger(input);
  acks.run();
  const settle = await sender.send(input.inbound.route, acks.documents);
  return (ref) => [acks.settle(ref), settle(ref)];
}

class Acknowledger {
  readonly documents: OutboundDocument[] = [];
  readonly #input: AckInput;
  readonly #partners: PartnerLookup;
  readonly #children: { artifact: NewArtifact; record?: number }[] = [];
  readonly #failures: { artifact: NewArtifact; error: () => ArtifactError }[] = [];
  readonly #events = new Map<string, NewArtifactEvent>();
  readonly #results = new Map<number, ParseResult>();
  #whole: ParseResult | undefined;
  #headers: Map<number, number> | undefined;

  constructor(input: AckInput) {
    this.#input = input;
    const { partners } = input.context.stage.config;
    this.#partners = new PartnerLookup(partners, input.editype, 'accept');
    if (!('failed' in input.parsed)) this.#index(input.parsed);
  }

  run(): void {
    // Each interchange and group has its own number, whatever the settings are (REQ-ENG-004).
    let slot = 0;
    for (const interchange of this.#input.interchanges) {
      if (this.#input.editype === 'x12') this.#x12(interchange, slot);
      else this.#edifact(interchange as EdifactInterchangeInfo, slot);
      slot += 1 + interchange.groups.length;
    }
  }

  settle(ref: RecordRef): StepOutcome {
    const parentId = this.#input.context.file.id;
    const artifacts = this.#children.map(({ artifact, record }) =>
      record === undefined ? artifact : { ...artifact, tree: ref(record) },
    );
    return {
      children: [{ parentId, artifacts }],
      childResults: this.#failures.map(({ artifact: { id, stage }, error }) => ({
        artifactId: id,
        stage,
        status: 'error',
        error: error(),
      })),
      otherEvents: [{ artifactId: parentId, events: [...this.#events.values()] }],
    };
  }

  #x12(interchange: InterchangeInfo, slot: number): void {
    const facts = envelopeFacts('x12', interchange);
    const failed = this.#failedIn(interchange);
    const sets = new Map<number, DocumentBoundary[]>();
    for (const document of interchange.documents) {
      if (document.group === undefined) continue;
      const own = sets.get(document.group);
      if (own === undefined) sets.set(document.group, [document]);
      else own.push(document);
    }
    // An acknowledgement is never acknowledged, or two systems would answer each other for ever.
    const groups = interchange.groups
      .map((group, index) => ({ group, index, documents: sets.get(index) ?? [] }))
      .filter(({ group }) => element(group.header.fields, 'GS01') !== 'FA');
    if (groups.length === 0) return;

    const first = this.#settings(facts, 0);
    if (
      first?.kind !== 'edifact-contrl' &&
      first?.ta1 === true &&
      element(interchange.header.fields, 'ISA13') !== undefined &&
      this.#due(first, failed === undefined ? 'accepted' : 'rejected') &&
      this.#owns(interchange.documents)
    ) {
      // Q-258: without a tenant grammar no X12 acknowledgement goes out, a TA1 neither.
      const grammar = this.#grammar(typeOf(first), facts.groupVersion(0));
      const field = grammar && unwritableTa1Field(interchange, this.#separators(facts, first));
      if (field !== undefined) {
        // SPEC-Q-446: the field is named, never the value (REQ-CON-008).
        const reason = `${field} would copy a value of the inbound ISA that is not of its format or holds a separator of the outbound envelope.`;
        this.#warn('TA1', reason, { field });
      } else if (grammar !== undefined) {
        this.#add(facts, 0, slot, first, () => ({
          tree: interchangeAckTree(interchange, failed),
          grammar: TA1_GRAMMAR,
          messageType: 'TA1',
        }));
      }
    }
    for (const { group, index, documents } of groups) {
      const settings = this.#settings(facts, index);
      if (settings === undefined || settings.kind === 'edifact-contrl') continue;
      if (element(group.header.fields, 'GS06') === undefined || !this.#owns(documents)) continue;
      const acks = this.#answer(documents);
      const status = failed === undefined ? worst(acks.map((a) => a.status)) : 'rejected';
      if (!this.#due(settings, status)) continue;
      const type = typeOf(settings);
      const grammar = this.#grammar(type, facts.groupVersion(index));
      if (grammar === undefined) continue;
      const own = failed && { failed: issuesWithin(failed, group) };
      // SPEC-Q-445: ST03 of a 999 is the GS08 of the group it is written in.
      const convention =
        type === '999' ? this.#envelope(facts, index, settings, type)?.gsVersion : undefined;
      const named = convention === undefined ? {} : { convention };
      this.#add(facts, index, slot + 1 + index, settings, () => ({
        tree: groupAckTree({ type, group, sets: acks, status, ...own, ...named }, grammar),
        grammar,
        messageType: type,
      }));
    }
  }

  /**
   * One CONTRL per interchange (WP-308a). An interchange of CONTRL messages alone is not answered,
   * and CONTRL messages among others are left out of the answer (R.1186 1.3.7).
   */
  #edifact(interchange: EdifactInterchangeInfo, slot: number): void {
    const facts = envelopeFacts('edifact', interchange);
    const settings = this.#settings(facts, undefined);
    const documents = interchange.documents.filter((d) => d.messageType !== 'CONTRL');
    if (settings?.kind !== 'edifact-contrl' || documents.length === 0) return;
    if (interchange.edifact.reference === '' || !this.#owns(interchange.documents)) return;
    const failed = this.#failedIn(interchange);
    const acks = this.#answer(documents);
    const rejected = failed !== undefined || mixesGroupsAndMessages(interchange);
    const status = rejected ? 'rejected' : worst(acks.map((a) => a.status));
    if (!this.#due(settings, status)) return;
    // Q-276 point 8: a syntax version 4 interchange is answered with the version 3 CONTRL too.
    const grammar = this.#grammar('CONTRL', CONTRL_VERSION);
    if (grammar === undefined) return;
    const { bytes } = this.#input;
    this.#add(facts, undefined, slot, settings, () => {
      const messages = acks.map((ack) => ({
        ...ack,
        identifier: unhIdentifier(bytes, interchange, ack.boundary),
      }));
      const { level } = settings;
      const tree = contrlTree({ level, interchange, messages, ...(failed && { failed }) }, grammar);
      return { tree, grammar, messageType: 'CONTRL' };
    });
  }

  /** The sender's settings, by the identifiers of the interchange or group. */
  #settings(facts: EnvelopeFacts, group: number | undefined): AcknowledgementSettings | undefined {
    const { fromPartnerId } = this.#partners.resolve(facts.parties(group), 0);
    const { partners } = this.#input.context.stage.config;
    const settings = partners.find((p) => p.id === fromPartnerId)?.attributes.acknowledgement;
    return settings?.when === 'never' ? undefined : settings;
  }

  /** SPEC-Q-276: point 5. `on-error` counts accepted with errors as an error. */
  #due({ when }: AcknowledgementSettings, status: AckStatus): boolean {
    return when === 'always' || (when === 'on-error' && status !== 'accepted');
  }

  /** One job answers for a part of the file that spans chunks: the one with its last document. */
  #owns(documents: readonly DocumentBoundary[]): boolean {
    const { chunk } = this.#input;
    if (chunk === undefined) return true;
    const last = documents.at(-1)?.range;
    if (last === undefined) return chunk.index === 0;
    return last.start >= chunk.start && last.end <= chunk.end;
  }

  #failedIn(interchange: InterchangeInfo): readonly Issue[] | undefined {
    const { parsed } = this.#input;
    return 'failed' in parsed ? issuesWithin(parsed.failed, interchange) : undefined;
  }

  #index(results: readonly ParseResult[]): void {
    for (const result of results) this.#results.set(result.plan.range.start, result);
    this.#whole ??= results.find((r) => r.plan.header === undefined);
  }

  /**
   * What the acknowledgement says of each document. SPEC-Q-276: point 9. One of another chunk that
   * cannot be read is rejected; the others keep the status of their own content.
   */
  #answer(boundaries: readonly DocumentBoundary[]): DocumentAck[] {
    if ('failed' in this.#input.parsed) return boundaries.map((b) => unparsed(b));
    const missing =
      this.#whole === undefined
        ? boundaries.filter(({ range }) => !this.#results.has(range.start))
        : [];
    const [first] = missing;
    const last = missing.at(-1);
    if (first !== undefined && last !== undefined) {
      this.#index(this.#input.parseAgain({ start: first.range.start, end: last.range.end }));
    }
    return boundaries.map((boundary) => {
      const result = this.#whole ?? this.#results.get(boundary.range.start);
      if (result === undefined) return unparsed(boundary);
      const { grammar } = result.plan;
      return documentAck(boundary, result, (offset) => this.#headerSegment(offset, grammar));
    });
  }

  /** The segment number of a document's header in a file that was parsed as one document. */
  #headerSegment(offset: number, grammar: EffectiveGrammar): number {
    if (this.#headers === undefined) {
      this.#headers = new Map();
      const { context, bytes, editype } = this.#input;
      for (const token of context.codecs.get(editype).tokenize(bytes, grammar).records) {
        if (token.offset !== undefined) this.#headers.set(token.offset, token.segment ?? 1);
      }
    }
    return this.#headers.get(offset) ?? 1;
  }

  /** The grammar of an acknowledgement; without one, a warning on the inbound file (Q-258). */
  #grammar(type: string, version: string | undefined): EffectiveGrammar | undefined {
    try {
      return this.#input.grammars.forEnvelope(this.#input.editype, { type, version });
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'CONFIG_INVALID') throw error;
      this.#warn(type, error.message);
      return undefined;
    }
  }

  /** The separators a TA1 for the sender is written with; none when its envelope is not known. */
  #separators(facts: EnvelopeFacts, settings: AcknowledgementSettings): string[] {
    const envelope = this.#envelope(facts, 0, settings, 'TA1');
    if (envelope === undefined) return [];
    const { element, component, segment } = envelope.separators;
    return [element, component, segment, envelope.repetitionSeparator];
  }

  /**
   * The X12 envelope settings an acknowledgement of the sender is written with, those of its leg, as
   * the envelope step finds them. Undefined when the leg or settings are not found; the envelope step
   * reports that.
   */
  #envelope(
    facts: EnvelopeFacts,
    group: number,
    settings: AcknowledgementSettings,
    messageType: string,
  ): X12Envelope | undefined {
    const { inbound, context } = this.#input;
    const { config } = context.stage;
    const { fromPartnerId: toPartnerId } = this.#partners.resolve(facts.parties(group), 0);
    if (toPartnerId === undefined) return undefined;
    const doc = { editype: 'x12', messageType, toPartnerId, test: facts.test } as const;
    const leg = acknowledgementLeg(config, inbound.route, doc, settings.outboundLegId);
    if (leg === undefined) return undefined;
    try {
      const envelope = envelopeSettings(config, leg, 'x12', toPartnerId);
      return envelope.editype === 'x12' ? envelope : undefined;
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'CONFIG_INVALID') throw error;
      return undefined;
    }
  }

  #warn(type: string, reason: string, data: Record<string, string> = {}): void {
    this.#events.set(type, {
      at: this.#input.context.stage.clock.now().toISOString(),
      level: 'warn',
      code: ACK_NOT_SENT_EVENT_CODE,
      message: `No ${type} acknowledgement was sent. ${reason}`,
      data: { messageType: type, ...data },
    });
  }

  #add(
    facts: EnvelopeFacts,
    group: number | undefined,
    slot: number,
    settings: AcknowledgementSettings,
    make: () => Made,
  ): void {
    const { context, inbound, editype } = this.#input;
    const { stage, file, cdx, issues, validateFields } = context;
    const parties = this.#partners.resolve(facts.parties(group), 0);
    const base: NewArtifact = {
      id: childId(file.id, 'translated', slot),
      kind: 'document',
      direction: 'out',
      stage: 'translated',
      runId: stage.job.runId,
      routeId: inbound.route.id,
      editype,
      test: facts.test,
      ...(parties.toPartnerId === undefined ? {} : { fromPartnerId: parties.toPartnerId }),
      ...(parties.fromPartnerId === undefined ? {} : { toPartnerId: parties.fromPartnerId }),
    };
    let made: Made;
    let record: number;
    try {
      made = make();
      record = cdx.append('output', base.id, made.tree);
      // WP-715: as for a translated output (SPEC-Q-540), so a restart reads it (`acks/restart.ts`).
      appendGrammar(cdx, base.id, made.grammar);
    } catch (error) {
      if (!isSpurError(error)) throw error;
      const artifact = { ...base, messageType: typeOf(settings) };
      this.#children.push({ artifact });
      this.#failures.push({ artifact, error: () => toArtifactError(error) });
      return;
    }
    const { tree, grammar, messageType } = made;
    const artifact = { ...base, messageType };
    this.#children.push({ artifact, record });
    const invalid = issueError(validateFields(tree, grammar, { mode: 'serialize' }));
    if (invalid !== undefined) {
      this.#failures.push({ artifact, error: issues.add(artifact.id, invalid) });
      return;
    }
    const { outboundLegId } = settings;
    // WP-320: the leg goes on the document, so the envelope step writes it with the settings read
    // here (SPEC-Q-445, SPEC-Q-446) and runs no filter hook on it.
    const leg = acknowledgementLeg(stage.config, inbound.route, artifact, outboundLegId);
    if (outboundLegId !== undefined && leg === undefined) {
      this.#failures.push({ artifact, error: () => legGone(outboundLegId) });
      return;
    }
    this.documents.push({
      artifact,
      tree,
      grammar,
      parentId: file.id,
      ...(leg === undefined ? {} : { leg }),
    });
  }
}

/** The leg may be on another route than the inbound file's. */
export const outboundLeg = (
  { routes }: CompiledConfig,
  id: string,
): CompiledOutboundLeg | undefined => routes.flatMap((r) => r.outbound).find((l) => l.id === id);

/**
 * The leg a generated acknowledgement goes out on: the one its settings name, else the first leg of
 * the route whose filters match, without filter hooks (REQ-ACK-002, WP-320). The generator reads its
 * envelope settings from this leg and sets it on the document, and a restart finds it again the
 * same way, so the envelope step never picks another one.
 */
export function acknowledgementLeg(
  config: CompiledConfig,
  route: Pick<CompiledRoute, 'outbound'> | undefined,
  doc: Parameters<typeof selectOutboundLeg>[1],
  outboundLegId: string | undefined,
): CompiledOutboundLeg | undefined {
  if (outboundLegId !== undefined) return outboundLeg(config, outboundLegId);
  return route === undefined ? undefined : selectOutboundLeg(route, doc, config);
}

export const legGone = (outboundLegId: string) =>
  ({
    code: 'CONFIG_INVALID',
    message: 'The outbound leg of the acknowledgement settings is not on an active route',
    details: { outboundLegId },
  }) satisfies ArtifactError;

/** UNH S009 0052 and 0054 of the CONTRL in the grammar packs: version 2, release 2. */
export const CONTRL_VERSION = '22';

type X12Settings = Extract<AcknowledgementSettings, { ta1?: unknown }>;
type X12Envelope = Extract<ReturnType<typeof envelopeSettings>, { editype: 'x12' }>;

function typeOf(settings: X12Settings): '997' | '999';
function typeOf(settings: AcknowledgementSettings): '997' | '999' | 'CONTRL';
function typeOf({ kind }: AcknowledgementSettings): '997' | '999' | 'CONTRL' {
  if (kind === 'edifact-contrl') return 'CONTRL';
  return kind === 'x12-997' ? '997' : '999';
}
