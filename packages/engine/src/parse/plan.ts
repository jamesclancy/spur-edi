import type { Editype } from '@spur/domain';
import {
  type ByteRange,
  type CodecGrammar,
  type CodecRegistry,
  type DocumentBoundary,
  type InterchangeInfo,
  type Issue,
  jsonArrayRanges,
  splitsAtDocumentStart,
  tokenizeEdifact,
  tokenizeX12,
} from '@spur/edi-core';
import type { EffectiveGrammar, GrammarDocument } from '@spur/grammar';
import type { ArtifactFields, CompiledConfig, CompiledInboundLeg } from '@spur/ports';
import type { EnvelopeType, GrammarLookup } from './config.ts';
import { envelopeFacts, PartnerLookup } from './partners.ts';

/** One document to parse: where it is, and what the envelope and the leg say about it. */
export interface DocumentPlan {
  /** Byte range in the root file. */
  readonly range: ByteRange;
  readonly grammar: EffectiveGrammar;
  readonly fields: Pick<ArtifactFields, 'fromPartnerId' | 'toPartnerId' | 'controlRef' | 'test'>;
  /**
   * The interchange the document was cut from: its header bytes give the codec the separators,
   * charset and decimal mark. Absent when the range is read as it stands.
   */
  readonly header?: ByteRange;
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
export type FilePlan = { documents: DocumentPlan[] } | { issues: Issue[] };

/** Documents of a CSV, fixed, XML or JSON file (REQ-PRT-002: partners fixed on the leg). */
export function planPlain(input: PlanInput, editype: Exclude<Editype, EdiEditype>): FilePlan {
  const { bytes, leg, chunk = { start: 0, end: bytes.length } } = input;
  const grammar = input.grammars.get(editype, leg.messageType);
  const fields = {
    ...(leg.fixedFromPartnerId === undefined ? {} : { fromPartnerId: leg.fixedFromPartnerId }),
    ...(leg.fixedToPartnerId === undefined ? {} : { toPartnerId: leg.fixedToPartnerId }),
  };
  const elements =
    editype === 'json' ? jsonArrayRanges(bytes.subarray(chunk.start, chunk.end)) : null;
  const ranges = elements?.map(({ start, end }) => ({
    start: chunk.start + start,
    end: chunk.start + end,
  })) ?? [chunk];
  return { documents: ranges.map((range) => ({ range, grammar, fields })) };
}

/** Documents of an EDIFACT or X12 file, from its envelope scan (Q-218, Q-249). */
export function planEdi(input: PlanInput, editype: EdiEditype): FilePlan {
  const { bytes, chunk, leg, config, grammars, registry } = input;
  const interchanges = registry.get(editype).scanEnvelope?.(bytes) ?? [];
  const issues = fileIssues(bytes, editype, interchanges);
  if (issues.length > 0) return { issues };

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
          ? messageIdentifier(bytes, header, document)
          : { type: document.messageType, version: facts.groupVersion(group) },
      );
      // The first document's grammar decides for the file.
      const whole = first && !splitsAtDocumentStart(grammar);
      first = false;
      if (outside) {
        // SPEC-Q-265: a file that is one document may still have been cut into chunks, because the
        // chunk planner knows no grammar. The job of the first chunk reads all of it.
        if (whole) return { documents: [] };
        continue;
      }
      const single = interchanges.length === 1 && interchange.documents.length === 1;
      const plan: DocumentPlan = {
        grammar,
        range: whole ? { start: 0, end: bytes.length } : range,
        ...(whole ? {} : { header }),
        fields: {
          ...partners.resolve(facts.parties(group), range.start),
          test: facts.test,
          ...(reference === undefined || (whole && !single) ? {} : { controlRef: reference }),
        },
      };
      if (whole) return { documents: [plan] };
      documents.push(plan);
    }
  }
  return { documents };
}

/** UNA and UNB, or ISA: everything before the interchange's first group or document. */
function headerRange({ range, groups, documents }: InterchangeInfo): ByteRange {
  const next = groups[0]?.range.start ?? range.end;
  return { start: range.start, end: Math.min(next, documents[0]?.range.start ?? range.end) };
}

/** Reads a segment by position only. */
const POSITIONAL: CodecGrammar = {
  checksum: '',
  grammar: {
    grammar: 1,
    editype: 'edifact',
    messageType: 'ENVELOPE',
    version: 1,
    structure: [],
    records: {},
  },
};

/** Enough bytes for any UNH, in four-byte characters too. */
const UNH_BYTES = 1024;

/** The message identifier (S009) of a message's UNH; the scan gives its type alone. */
function messageIdentifier(
  bytes: Uint8Array,
  header: ByteRange,
  { range, messageType }: DocumentBoundary,
): EnvelopeType {
  const end = Math.min(range.end, range.start + UNH_BYTES);
  const head = withHeader(bytes, header, { start: range.start, end });
  const [unh] = tokenizeEdifact(head, POSITIONAL).records;
  const id = unh?.fields._2;
  const part = (n: string): string =>
    typeof id === 'object' && !Array.isArray(id) ? (id[n] ?? '') : '';
  return { type: messageType, version: part('_2') + part('_3') };
}

/** The bytes of `range` behind the header of its interchange. */
export function withHeader(bytes: Uint8Array, header: ByteRange, range: ByteRange): Uint8Array {
  return Buffer.concat([
    bytes.subarray(header.start, header.end),
    bytes.subarray(range.start, range.end),
  ]);
}

// SPEC-Q-266
/** A trailer of one document whose count or reference is wrong: that document's own error. */
export const isDocumentTrailer = (issue: Issue): boolean =>
  issue.kind !== undefined && (issue.recordId === 'UNT' || issue.recordId === 'SE');

/**
 * The problems that fail the whole file (REQ-GRM-007, REQ-GRM-008): a broken envelope, and
 * unreadable segments outside every document. The scan reports no issues, so this is a tokenizer
 * pass of the whole file whose records are dropped. Problems inside a document are found again
 * when it is parsed, and stay there. So does the node cap, which this pass may reach (Q-218).
 */
function fileIssues(
  bytes: Uint8Array,
  editype: EdiEditype,
  interchanges: readonly InterchangeInfo[],
): Issue[] {
  const all = editype === 'edifact' ? edifactIssues(bytes) : x12Issues(bytes);
  const candidates = all.filter((i) => i.severity === 'error' && i.code !== 'PARSE_STRUCTURE');
  const ranges = candidates.some((i) => i.code !== 'ENVELOPE_INVALID')
    ? interchanges.flatMap((i) => i.documents.map((d) => d.range))
    : [];
  const issues = candidates.filter(({ offset, ...issue }) =>
    issue.code === 'ENVELOPE_INVALID'
      ? !isDocumentTrailer(issue)
      : offset === undefined || !ranges.some((r) => offset >= r.start && offset < r.end),
  );
  if (issues.length > 0) return issues;
  const broken = (message: string, offset: number): Issue[] => [
    { code: 'ENVELOPE_INVALID', severity: 'error', message, offset },
  ];
  if (interchanges.length === 0) return broken('The file holds no interchange', 0);
  // Past the node cap the X12 pass stops before it sees a missing trailer.
  const open = interchanges.find((i) => i.trailer === undefined);
  return open === undefined ? [] : broken('Interchange has no trailer', open.range.start);
}

/** One-byte characters, so no byte is refused here; the document's own grammar decides. */
const X12_ENVELOPE: GrammarDocument = {
  ...POSITIONAL.grammar,
  editype: 'x12',
  syntax: { charset: 'ISO-8859-1' },
};

const edifactIssues = (bytes: Uint8Array): readonly Issue[] =>
  tokenizeEdifact(bytes, POSITIONAL).issues;

function x12Issues(bytes: Uint8Array): readonly Issue[] {
  const tokens = tokenizeX12(bytes, X12_ENVELOPE);
  // Drained first: reading `issues` before that would keep every record.
  for (const _ of tokens.records);
  return tokens.issues;
}
