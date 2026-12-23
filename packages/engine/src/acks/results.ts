import {
  type DocumentBoundary,
  type InterchangeInfo,
  type Issue,
  parseFieldAddress,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type { DocumentPlan } from '../parse/plan.ts';

export type AckStatus = 'accepted' | 'accepted-with-errors' | 'rejected';

/** What parsing one planned document found. */
export interface ParseResult {
  readonly plan: DocumentPlan;
  readonly issues: readonly Issue[];
}

/** One transaction set or message as an acknowledgement reports it. */
export interface DocumentAck {
  readonly boundary: DocumentBoundary;
  readonly status: AckStatus;
  readonly notes: ErrorNotes;
}

export interface ElementNote {
  /** 1-based position of the element in its segment. */
  readonly element: number;
  /** 1-based position of the component, for an error inside a composite. */
  readonly component?: number;
  readonly issue: Issue;
}

/** One segment in error. */
export interface SegmentNote {
  readonly tag: string;
  /** Position in the document: ST or UNH is 1. */
  readonly position: number;
  /** The segment's own problem; absent when only its elements have one. */
  readonly issue?: Issue;
  readonly elements: readonly ElementNote[];
}

export interface ErrorNotes {
  readonly segments: readonly SegmentNote[];
  /** Errors of the document's trailer, and errors without a segment to point at. */
  readonly document: readonly Issue[];
}

const NO_NOTES: ErrorNotes = { segments: [], document: [] };

/** The worst status of the parts; `accepted` without parts. */
export function worst(statuses: readonly AckStatus[]): AckStatus {
  if (statuses.includes('rejected')) return 'rejected';
  return statuses.includes('accepted-with-errors') ? 'accepted-with-errors' : 'accepted';
}

/**
 * The status and errors of each document of an interchange. A result may cover several of them, when
 * the grammar reads the whole file as one document: an error anywhere then rejects all, because
 * nothing of the file goes on. `headerSegment` gives a header's segment number in such a file.
 */
export function documentAck(
  boundary: DocumentBoundary,
  { plan, issues }: ParseResult,
  headerSegment: (offset: number) => number,
): DocumentAck {
  const status = issues.some((i) => i.severity === 'error')
    ? 'rejected'
    : worst(issues.length > 0 ? ['accepted-with-errors'] : []);
  let own = issues;
  if (plan.header === undefined && issues.length > 0) {
    const before = headerSegment(boundary.range.start) - 1;
    own = issues
      .filter(({ offset }) => offset !== undefined && within(offset, boundary))
      .map((i) => (i.segment === undefined ? i : { ...i, segment: i.segment - before }));
  }
  return { boundary, status, notes: errorNotes(own, plan.grammar) };
}

/** A document of a file that failed as a whole: rejected, and never parsed. */
export const unparsed = (boundary: DocumentBoundary): DocumentAck => ({
  boundary,
  status: 'rejected',
  notes: NO_NOTES,
});

const within = (offset: number, { range }: DocumentBoundary | InterchangeInfo): boolean =>
  offset >= range.start && offset < range.end;

/** The issues of a failed file that lie in one of its interchanges. */
export const issuesWithin = (
  issues: readonly Issue[],
  part: Pick<InterchangeInfo, 'range'>,
): Issue[] =>
  issues.filter(
    (i) => i.offset !== undefined && i.offset >= part.range.start && i.offset < part.range.end,
  );

function errorNotes(issues: readonly Issue[], grammar: EffectiveGrammar): ErrorNotes {
  const document: Issue[] = [];
  const segments: (SegmentNote & { elements: ElementNote[] })[] = [];
  const withElements = new Map<number, SegmentNote & { elements: ElementNote[] }>();
  for (const issue of issues) {
    const { recordId: tag, segment: position, field } = issue;
    if (tag === undefined || position === undefined || issue.kind?.startsWith('envelope.')) {
      document.push(issue);
      continue;
    }
    if (field === undefined) {
      segments.push({ tag, position, issue, elements: [] });
      continue;
    }
    let note = withElements.get(position);
    if (note === undefined) {
      note = { tag, position, elements: [] };
      withElements.set(position, note);
      segments.push(note);
    }
    const at = elementPosition(tag, field, grammar);
    if (at !== undefined) note.elements.push({ ...at, issue });
  }
  // The order of the segments in the document; `sort` is stable.
  return { document, segments: segments.sort((a, b) => a.position - b.position) };
}

/** Where a field address points in its segment, by the grammar or by a codec's positional key. */
function elementPosition(
  tag: string,
  address: string,
  grammar: EffectiveGrammar,
): Pick<ElementNote, 'element' | 'component'> | undefined {
  const { field, sub } = parseFieldAddress(address);
  const fields = grammar.records.get(tag)?.fields ?? [];
  const index = fields.findIndex((f) => f.id === field);
  const element = index < 0 ? positional(field, tag) : index + 1;
  if (element === undefined) return undefined;
  if (sub === undefined) return { element };
  const at = fields[index]?.composite?.findIndex((s) => s.id === sub) ?? -1;
  const component = at < 0 ? positional(sub, '') : at + 1;
  return { element, ...(component === undefined ? {} : { component }) };
}

/** `ZHD04`, `_4` or `04`: the keys the codecs give what a grammar does not define. */
function positional(key: string, tag: string): number | undefined {
  const rest = key.startsWith('_')
    ? key.slice(1)
    : key.startsWith(tag)
      ? key.slice(tag.length)
      : '';
  return /^\d+$/.test(rest) ? Number(rest) : undefined;
}
