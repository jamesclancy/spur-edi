import { type AcknowledgementSettings, childId, isSpurError } from '@spur/domain';
import type { ByteRange, DocumentBoundary, InterchangeInfo, Issue, Node } from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type {
  ArtifactError,
  CompiledOutboundLeg,
  NewArtifact,
  NewArtifactEvent,
} from '@spur/ports';
import { toArtifactError } from '../handler.ts';
import type { GrammarLookup, InboundLeg } from '../parse/config.ts';
import { issueError } from '../parse/issues.ts';
import { type EnvelopeFacts, envelopeFacts, PartnerLookup } from '../parse/partners.ts';
import { type EdiEditype, messageIdentifier } from '../parse/plan.ts';
import type {
  DocumentStep,
  OutboundDocument,
  ProcessContext,
  RecordRef,
  StepOutcome,
} from '../parse/stage.ts';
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
import { element, groupAckTree, interchangeAckTree, TA1_GRAMMAR } from './x12.ts';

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
  /** Parses every document of the file, for a group or interchange that spans chunks. */
  parseAll(): readonly ParseResult[];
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
  #results: ReadonlyMap<number, ParseResult>;
  #whole: ParseResult | undefined;
  #headers: Map<number, number> | undefined;

  constructor(input: AckInput) {
    this.#input = input;
    const { partners } = input.context.stage.config;
    this.#partners = new PartnerLookup(partners, input.editype, 'accept');
    this.#results = new Map();
    if (!('failed' in input.parsed)) this.#index(input.parsed);
  }

  run(): void {
    // Each interchange and group has its own number, whatever the settings are (REQ-ENG-004).
    let slot = 0;
    for (const interchange of this.#input.interchanges) {
      if (this.#input.editype === 'x12') this.#x12(interchange, slot);
      else this.#edifact(interchange, slot);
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
      events: [...this.#events.values()],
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
      if (grammar !== undefined) {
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
      const acks = documents.map((d) => this.#document(d));
      const status = failed === undefined ? worst(acks.map((a) => a.status)) : 'rejected';
      if (!this.#due(settings, status)) continue;
      const type = typeOf(settings);
      const grammar = this.#grammar(type, facts.groupVersion(index));
      if (grammar === undefined) continue;
      const own = failed && { failed: issuesWithin(failed, group) };
      this.#add(facts, index, slot + 1 + index, settings, () => ({
        tree: groupAckTree({ type, group, sets: acks, status, ...own }, grammar),
        grammar,
        messageType: type,
      }));
    }
  }

  #edifact(interchange: InterchangeInfo, slot: number): void {
    const facts = envelopeFacts('edifact', interchange);
    const settings = this.#settings(facts, undefined);
    const documents = interchange.documents.filter((d) => d.messageType !== 'CONTRL');
    if (settings?.kind !== 'edifact-contrl' || documents.length === 0) return;
    if (element(interchange.header.fields, '0020') === undefined) return;
    if (!this.#owns(interchange.documents)) return;
    const failed = this.#failedIn(interchange);
    const acks = documents.map((d) => this.#document(d));
    const status = failed === undefined ? worst(acks.map((a) => a.status)) : 'rejected';
    if (!this.#due(settings, status)) return;
    const grammar = this.#grammar('CONTRL', 'D3');
    if (grammar === undefined) return;
    this.#add(facts, undefined, slot, settings, () => {
      const messages = acks.map((ack) => ({
        ...ack,
        identifier: messageIdentifier(this.#input.bytes, interchange, ack.boundary),
      }));
      const { level } = settings;
      const own = failed && { failed };
      return {
        tree: contrlTree({ level, interchange, messages, status, ...own }, grammar),
        grammar,
        messageType: 'CONTRL',
      };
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
    this.#results = new Map(results.map((r) => [r.plan.range.start, r]));
    this.#whole = results.find((r) => r.plan.header === undefined);
  }

  #document(boundary: DocumentBoundary): DocumentAck {
    if ('failed' in this.#input.parsed) return unparsed(boundary);
    const find = () => this.#whole ?? this.#results.get(boundary.range.start);
    let result = find();
    if (result === undefined) {
      this.#index(this.#input.parseAll());
      result = find();
    }
    if (result === undefined) return unparsed(boundary);
    const { grammar } = result.plan;
    return documentAck(boundary, result, (offset) => this.#headerSegment(offset, grammar));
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
      this.#events.set(type, {
        at: this.#input.context.stage.clock.now().toISOString(),
        level: 'warn',
        code: ACK_NOT_SENT_EVENT_CODE,
        message: `No ${type} acknowledgement was sent. ${error.message}`,
        data: { messageType: type },
      });
      return undefined;
    }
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
    try {
      made = make();
    } catch (error) {
      if (!isSpurError(error)) throw error;
      const artifact = { ...base, messageType: typeOf(settings) };
      this.#children.push({ artifact });
      this.#failures.push({ artifact, error: () => toArtifactError(error) });
      return;
    }
    const { tree, grammar, messageType } = made;
    const artifact = { ...base, messageType };
    this.#children.push({ artifact, record: cdx.append('output', artifact.id, tree) });
    const invalid = issueError(validateFields(tree, grammar, { mode: 'serialize' }));
    if (invalid !== undefined) {
      this.#failures.push({ artifact, error: issues.add(artifact.id, invalid) });
      return;
    }
    const { outboundLegId } = settings;
    const leg = outboundLegId === undefined ? undefined : this.#leg(outboundLegId);
    if (outboundLegId !== undefined && leg === undefined) {
      const error: ArtifactError = {
        code: 'CONFIG_INVALID',
        message: 'The outbound leg of the acknowledgement settings is not on an active route',
        details: { outboundLegId },
      };
      this.#failures.push({ artifact, error: () => error });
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

  /** The leg may be on another route than the inbound file's. */
  #leg(id: string): CompiledOutboundLeg | undefined {
    const { routes } = this.#input.context.stage.config;
    return routes.flatMap((r) => r.outbound).find((l) => l.id === id);
  }
}

function typeOf(settings: Extract<AcknowledgementSettings, { ta1?: unknown }>): '997' | '999';
function typeOf(settings: AcknowledgementSettings): '997' | '999' | 'CONTRL';
function typeOf({ kind }: AcknowledgementSettings): '997' | '999' | 'CONTRL' {
  if (kind === 'edifact-contrl') return 'CONTRL';
  return kind === 'x12-997' ? '997' : '999';
}
