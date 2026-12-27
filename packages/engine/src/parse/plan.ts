import { type Editype, isSpurError } from '@spur/domain';
import {
  type ByteRange,
  type CodecRegistry,
  type DocumentBoundary,
  type InterchangeInfo,
  type Issue,
  jsonArrayRanges,
  splitsAtDocumentStart,
  tokenizeEdifact,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type {
  ArtifactFields,
  CompiledConfig,
  CompiledInboundLeg,
  ScriptIdentifier,
} from '@spur/ports';
import { invalidElement, isJsonArray } from '../json-array.ts';
import type { EnvelopeType, GrammarLookup } from './config.ts';
import { allNumbers, type EnvelopeNumber, NumberScan } from './control-numbers.ts';
import { fileIssues, POSITIONAL } from './envelope.ts';
import { type EnvelopeParty, envelopeFacts, PartnerLookup } from './partners.ts';

/** One document to parse: where it is, and what the envelope and the leg say about it. */
export interface DocumentPlan {
  /** Byte range in the root file. */
  readonly range: ByteRange;
  /** Number of the document in the root file, from 0. Absent: its number in the job. */
  readonly index?: number;
  readonly grammar: EffectiveGrammar;
  readonly fields: Pick<ArtifactFields, 'fromPartnerId' | 'toPartnerId' | 'controlRef' | 'test'>;
  /**
   * The interchange the document was cut from: its header bytes give the codec the separators,
   * charset and decimal mark. Absent when the range is read as it stands.
   */
  readonly header?: ByteRange;
  /** Sender and receiver as the interchange header names them. */
  readonly identifiers?: EnvelopeIdentifiers;
  /** The control numbers of the document and of the envelopes around it (REQ-ENV-004). */
  readonly numbers?: readonly EnvelopeNumber[];
}

export interface EnvelopeIdentifiers {
  sender?: ScriptIdentifier;
  receiver?: ScriptIdentifier;
}

/** Editypes read through an envelope. */
export type EdiEditype = 'edifact' | 'x12';

export const isEdi = (editype: Editype): editype is EdiEditype =>
  editype === 'edifact' || editype === 'x12';

/** Editypes whose inbound control numbers are recorded (REQ-ENV-004): EDIFACT, X12, TRADACOMS. */
export type NumberedEditype = EdiEditype | 'tradacoms';

export const isNumbered = (editype: Editype): editype is NumberedEditype =>
  isEdi(editype) || editype === 'tradacoms';

export interface PlanInput {
  /** The whole root file. */
  readonly bytes: Uint8Array;
  /** The chunk's range, when the job has one. */
  readonly chunk: ByteRange | undefined;
  /**
   * Set to read documents again for an acknowledgement (REQ-ACK-001), in place of `chunk`: plans the
   * documents in this range, and leaves out those that cannot be planned. They fail in their own job.
   */
  readonly answering?: ByteRange;
  readonly leg: CompiledInboundLeg;
  readonly config: CompiledConfig;
  readonly grammars: GrammarLookup;
  readonly registry: CodecRegistry;
}

/** Either the documents of the job, or the issues that fail the file. */
export type FilePlan = (
  | {
      documents: DocumentPlan[];
      /** The root file, not only this chunk of it, holds exactly one document. */
      single: boolean;
    }
  | { issues: Issue[] }
) & {
  /** The interchanges of an EDI file, for its acknowledgements. */
  interchanges?: readonly InterchangeInfo[];
};

/**
 * Documents of a CSV, fixed, XML or JSON file (REQ-PRT-002: partners fixed on the leg). A top-level
 * JSON array splits into its elements whatever the grammar, whose root is always one object.
 */
export function planPlain(input: PlanInput, editype: Exclude<Editype, EdiEditype>): FilePlan {
  const { bytes, leg, chunk } = input;
  const grammar = input.grammars.get(editype, leg.messageType);
  const fields = {
    ...(leg.fixedFromPartnerId === undefined ? {} : { fromPartnerId: leg.fixedFromPartnerId }),
    ...(leg.fixedToPartnerId === undefined ? {} : { toPartnerId: leg.fixedToPartnerId }),
  };
  if (editype !== 'json' || !isJsonArray(bytes)) {
    const range = chunk ?? { start: 0, end: bytes.length };
    return { documents: [{ range, grammar, fields }], single: true };
  }
  const elements = jsonArrayRanges(bytes);
  // The codec reads the whole text to say where it breaks.
  if (elements === null)
    return { issues: input.registry.get(editype).tokenize(bytes, grammar).issues };
  // The chunk planner cuts only arrays whose elements are all valid, so a chunk job need not look.
  const invalid = chunk === undefined ? invalidElement(bytes, elements) : undefined;
  if (invalid !== undefined) return { issues: [invalid] };
  const documents = elements.map((range, index) => ({ range, index, grammar, fields }));
  return {
    documents:
      chunk === undefined
        ? documents
        : documents.filter(({ range }) => range.start >= chunk.start && range.end <= chunk.end),
    single: documents.length === 1,
  };
}

/** Documents of an EDIFACT or X12 file, from its envelope scan (Q-218, Q-249). */
export function planEdi(input: PlanInput, editype: EdiEditype): FilePlan {
  const { bytes, answering, leg, config, grammars, registry } = input;
  const part = answering ?? input.chunk;
  const interchanges = registry.get(editype).scanEnvelope?.(bytes) ?? [];
  const issues = fileIssues(bytes, editype, interchanges);
  if (issues.length > 0) return { issues, interchanges };

  const partners = new PartnerLookup(config.partners, editype, leg.unknownPartnerPolicy);
  const grammarOf = (type: () => EnvelopeType): EffectiveGrammar =>
    leg.messageType === undefined
      ? grammars.forEnvelope(editype, type())
      : grammars.get(editype, leg.messageType);

  const [interchange, ...others] = interchanges;
  const single = others.length === 0 && interchange?.documents.length === 1;
  const scan = new NumberScan(partners);
  const documents: DocumentPlan[] = [];
  let first = true;
  for (const interchange of interchanges) {
    const facts = envelopeFacts(editype, interchange);
    const header = headerRange(interchange);
    for (const document of interchange.documents) {
      try {
        const { range, group, reference } = document;
        // Read again for an acknowledgement, a document has its numbers recorded by its own job.
        const numbers = answering === undefined ? scan.of(facts, interchange, document) : undefined;
        const outside = part !== undefined && (range.start < part.start || range.end > part.end);
        if (outside && !first) continue;
        const grammar = grammarOf(() =>
          editype === 'edifact'
            ? messageIdentifier(bytes, header, document)
            : { type: document.messageType, version: facts.groupVersion(group) },
        );
        // The first document's grammar decides for the file.
        const whole = first && !splitsAtDocumentStart(grammar);
        first = false;
        if (outside && !(whole && answering)) {
          // Q-265 point 3: a file that is one document may still have been cut into chunks, because the
          // chunk planner knows no grammar. The job of the first chunk reads all of it.
          if (whole) return { documents: [], single: true, interchanges };
          continue;
        }
        const parties = facts.parties(group);
        const plan: DocumentPlan = {
          grammar,
          identifiers: {
            ...identifier('sender', parties.sender),
            ...identifier('receiver', parties.receiver),
          },
          ...(numbers && {
            numbers: whole ? allNumbers(editype, interchanges, partners) : numbers,
          }),
          range: whole ? { start: 0, end: bytes.length } : range,
          ...(whole ? {} : { header }),
          fields: {
            ...partners.resolve(parties, range.start),
            test: facts.test,
            ...(reference === undefined || (whole && !single) ? {} : { controlRef: reference }),
          },
        };
        if (whole) return { documents: [plan], single: true, interchanges };
        documents.push(plan);
      } catch (error) {
        if (answering === undefined || !isSpurError(error)) throw error;
      }
    }
  }
  return { documents, single, interchanges };
}

/** The first identifier of a role: UNB S002 or S003, ISA06 or ISA08, else GS02 or GS03. */
function identifier(
  role: keyof EnvelopeIdentifiers,
  [party]: readonly EnvelopeParty[],
): EnvelopeIdentifiers {
  return party === undefined ? {} : { [role]: { qualifier: party.qualifier, value: party.id } };
}

/** UNA and UNB, or ISA: everything before the interchange's first group or document. */
function headerRange({ range, groups, documents }: InterchangeInfo): ByteRange {
  const next = groups[0]?.range.start ?? range.end;
  return { start: range.start, end: Math.min(next, documents[0]?.range.start ?? range.end) };
}

/** Enough bytes for any UNH, in four-byte characters too. */
const UNH_BYTES = 1024;

/** The message identifier (S009) of a message's UNH; the scan gives its type alone. */
function messageIdentifier(
  bytes: Uint8Array,
  header: ByteRange,
  boundary: DocumentBoundary,
): EnvelopeType {
  const id = identifierOf(bytes, header, boundary);
  return { type: boundary.messageType, version: (id['0052'] ?? '') + (id['0054'] ?? '') };
}

/** The components of S009, in order. */
const S009 = ['0065', '0052', '0054', '0051', '0057'];

/** The S009 components of a message's UNH by id, for a CONTRL that names it (WP-308a). */
export const unhIdentifier = (
  bytes: Uint8Array,
  interchange: InterchangeInfo,
  boundary: DocumentBoundary,
): Readonly<Record<string, string>> => identifierOf(bytes, headerRange(interchange), boundary);

function identifierOf(
  bytes: Uint8Array,
  header: ByteRange,
  { range }: DocumentBoundary,
): Record<string, string> {
  const end = Math.min(range.end, range.start + UNH_BYTES);
  const head = withHeader(bytes, header, { start: range.start, end });
  const [unh] = tokenizeEdifact(head, POSITIONAL).records;
  const id = unh?.fields._2;
  const parts = typeof id === 'object' && !Array.isArray(id) ? id : {};
  const found = S009.map((component, i) => [component, parts[`_${i + 1}`] ?? ''] as const);
  return Object.fromEntries(found.filter(([, value]) => value !== ''));
}

/** The bytes of `range` behind the header of its interchange. */
export function withHeader(bytes: Uint8Array, header: ByteRange, range: ByteRange): Uint8Array {
  return Buffer.concat([
    bytes.subarray(header.start, header.end),
    bytes.subarray(range.start, range.end),
  ]);
}
