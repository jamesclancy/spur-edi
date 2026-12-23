import type { Editype } from '@spur/domain';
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
}

export interface EnvelopeIdentifiers {
  sender?: ScriptIdentifier;
  receiver?: ScriptIdentifier;
}

/** Editypes read through an envelope. */
export type EdiEditype = 'edifact' | 'x12';

export const isEdi = (editype: Editype): editype is EdiEditype =>
  editype === 'edifact' || editype === 'x12';

export interface PlanInput {
  /** The whole root file. */
  readonly bytes: Uint8Array;
  /** The chunk's range, when the job has one. */
  readonly chunk: ByteRange | undefined;
  readonly leg: CompiledInboundLeg;
  readonly config: CompiledConfig;
  readonly grammars: GrammarLookup;
  readonly registry: CodecRegistry;
}

/** Either the documents of the job, or the issues that fail the file. */
export type FilePlan = ({ documents: DocumentPlan[] } | { issues: Issue[] }) & {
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
    return { documents: [{ range: chunk ?? { start: 0, end: bytes.length }, grammar, fields }] };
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
  };
}

/** Documents of an EDIFACT or X12 file, from its envelope scan (Q-218, Q-249). */
export function planEdi(input: PlanInput, editype: EdiEditype): FilePlan {
  const { bytes, chunk, leg, config, grammars, registry } = input;
  const interchanges = registry.get(editype).scanEnvelope?.(bytes) ?? [];
  const issues = fileIssues(bytes, editype, interchanges);
  if (issues.length > 0) return { issues, interchanges };

  const partners = new PartnerLookup(config.partners, editype, leg.unknownPartnerPolicy);
  const grammarOf = (type: () => EnvelopeType): EffectiveGrammar =>
    leg.messageType === undefined
      ? grammars.forEnvelope(editype, type())
      : grammars.get(editype, leg.messageType);

  const documents: DocumentPlan[] = [];
  let first = true;
  for (const interchange of interchanges) {
    const facts = envelopeFacts(editype, interchange);
    const header = headerRange(interchange);
    for (const document of interchange.documents) {
      const { range, group, reference } = document;
      const outside = chunk !== undefined && (range.start < chunk.start || range.end > chunk.end);
      if (outside && !first) continue;
      const grammar = grammarOf(() =>
        editype === 'edifact'
          ? messageType(messageIdentifier(bytes, interchange, document))
          : { type: document.messageType, version: facts.groupVersion(group) },
      );
      // The first document's grammar decides for the file.
      const whole = first && !splitsAtDocumentStart(grammar);
      first = false;
      if (outside) {
        // Q-265 point 3: a file that is one document may still have been cut into chunks, because the
        // chunk planner knows no grammar. The job of the first chunk reads all of it.
        if (whole) return { documents: [], interchanges };
        continue;
      }
      const single = interchanges.length === 1 && interchange.documents.length === 1;
      const parties = facts.parties(group);
      const plan: DocumentPlan = {
        grammar,
        identifiers: {
          ...identifier('sender', parties.sender),
          ...identifier('receiver', parties.receiver),
        },
        range: whole ? { start: 0, end: bytes.length } : range,
        ...(whole ? {} : { header }),
        fields: {
          ...partners.resolve(parties, range.start),
          test: facts.test,
          ...(reference === undefined || (whole && !single) ? {} : { controlRef: reference }),
        },
      };
      if (whole) return { documents: [plan], interchanges };
      documents.push(plan);
    }
  }
  return { documents, interchanges };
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

const messageType = (id: Readonly<Record<string, string>>): EnvelopeType => ({
  type: id['0065'],
  version: `${id['0052'] ?? ''}${id['0054'] ?? ''}`,
});

/** The components of S009 in order. */
const S009 = ['0065', '0052', '0054', '0051', '0057'];

/** The message identifier (S009) of a message's UNH, by component; the scan gives its type alone. */
export function messageIdentifier(
  bytes: Uint8Array,
  interchange: InterchangeInfo,
  { range, messageType }: DocumentBoundary,
): Readonly<Record<string, string>> {
  const header = headerRange(interchange);
  const end = Math.min(range.end, range.start + UNH_BYTES);
  const head = withHeader(bytes, header, { start: range.start, end });
  const [unh] = tokenizeEdifact(head, POSITIONAL).records;
  const id = unh?.fields._2;
  const parts = typeof id === 'object' && !Array.isArray(id) ? id : {};
  const found = S009.map((component, i) => [component, parts[`_${i + 1}`] ?? ''] as const);
  return {
    ...Object.fromEntries(found.filter(([, value]) => value !== '')),
    ...(messageType === undefined ? {} : { '0065': messageType }),
  };
}

/** The bytes of `range` behind the header of its interchange. */
export function withHeader(bytes: Uint8Array, header: ByteRange, range: ByteRange): Uint8Array {
  return Buffer.concat([
    bytes.subarray(header.start, header.end),
    bytes.subarray(range.start, range.end),
  ]);
}
