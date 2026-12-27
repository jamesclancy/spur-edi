import {
  type ByteRange,
  type CodecGrammar,
  type DocumentBoundary,
  EDIFACT_SYNTAX_IDS,
  type EdifactInterchangeInfo,
  encode,
  type InterchangeInfo,
  type Issue,
  readIsa,
  tokenizeEdifact,
  tokenizeTradacoms,
  tokenizeX12,
} from '@spur/edi-core';
import type { GrammarDocument } from '@spur/grammar';
import type { NumberedEditype } from './plan.ts';

/** Reads a segment by position only. */
export const POSITIONAL: CodecGrammar = {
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

/** One-byte characters, so no byte is refused here; the document's own grammar decides. */
const X12_ENVELOPE: GrammarDocument = {
  ...POSITIONAL.grammar,
  editype: 'x12',
  syntax: { charset: 'ISO-8859-1' },
};

/** TRADACOMS envelope segments only: the outline holds no message content (WP-703). */
const TRADACOMS_ENVELOPE: GrammarDocument = { ...X12_ENVELOPE, editype: 'tradacoms' };

/**
 * The problems that fail the whole file (REQ-GRM-007, REQ-GRM-008): a broken envelope, and
 * unreadable segments outside every document. The scan reports no issues, so this is a tokenizer
 * pass. It reads an outline of the file, in which every complete document is replaced by an empty
 * one: neither the node cap nor the codecs' issue limit can then hide an envelope problem behind
 * the documents' size or errors. Those are found when each document is parsed, and stay there.
 */
export function fileIssues(
  bytes: Uint8Array,
  editype: NumberedEditype,
  interchanges: readonly InterchangeInfo[],
): Issue[] {
  const outline = outlineOf(bytes, editype, interchanges);
  const { issues, messages } =
    editype === 'edifact'
      ? tokenizeEdifact(outline.bytes, POSITIONAL)
      : {
          issues: editype === 'x12' ? x12Issues(outline.bytes) : tradacomsIssues(outline.bytes),
          messages: [],
        };
  const errors = issues
    // The record cap: more than 499,999 messages reach it, and the checks go on past it.
    .filter((i) => i.severity === 'error' && i.code !== 'PARSE_STRUCTURE')
    .map((i) => outline.inFile(i));
  // Q-276 point 4: the CONTRL rejects such an interchange whole (0085 code 30), so none of it goes on.
  const mixed = editype === 'edifact' ? interchanges.flatMap(mixedIssue) : [];
  if (mixed.length > 0 || errors.length > 0) return [...mixed, ...errors];
  if (interchanges.length === 0) return [broken('The file holds no interchange', 0)];
  if (messages.length === outline.emptied.size) return [];
  // The codec accepts a message after a UNZ, but no interchange lists it: it would be lost.
  const stray = messages.find((m) => !outline.emptied.has(m.range.start));
  return stray === undefined
    ? []
    : [outline.inFile(broken('Message is outside an interchange', stray.range.start))];
}

/**
 * An EDIFACT interchange whose messages are partly in functional groups and partly outside any:
 * an error of the interchange itself (R.1186 0085 code 30). The envelope scan accepts it, and its
 * UNZ counts only the groups.
 */
export const mixesGroupsAndMessages = ({ groups, documents }: InterchangeInfo): boolean =>
  groups.length > 0 && documents.some((d) => d.group === undefined);

function mixedIssue(interchange: InterchangeInfo): Issue[] {
  if (!mixesGroupsAndMessages(interchange)) return [];
  const loose = interchange.documents.find((d) => d.group === undefined) as DocumentBoundary;
  const message = 'Interchange mixes functional groups with messages outside any group';
  return [broken(message, loose.range.start)];
}

const broken = (message: string, offset: number): Issue => ({
  code: 'ENVELOPE_INVALID',
  severity: 'error',
  message,
  offset,
});

/**
 * TRADACOMS (WP-703): the outline keeps each message's MHD reference, so the tokenizer checks the
 * END count and the 1..n sequence (Q-825); segments outside every message are reported as well.
 */
function tradacomsIssues(bytes: Uint8Array): readonly Issue[] {
  const tokens = tokenizeTradacoms(bytes, TRADACOMS_ENVELOPE);
  for (const _ of tokens.records);
  return tokens.issues;
}

function x12Issues(bytes: Uint8Array): readonly Issue[] {
  const tokens = tokenizeX12(bytes, X12_ENVELOPE);
  // Drained first: reading `issues` before that would keep every record.
  for (const _ of tokens.records);
  return tokens.issues;
}

interface Outline {
  readonly bytes: Uint8Array;
  /** Where the emptied documents start in `bytes`. */
  readonly emptied: ReadonlySet<number>;
  /** The issue with its positions in the file instead of the outline. */
  inFile(issue: Issue): Issue;
}

/** A part of the file the outline keeps as it is. */
interface Kept {
  /** Where it starts in the outline and in the file. */
  readonly at: number;
  readonly from: number;
  /** Segments the emptied documents before it lost. */
  readonly lost: number;
}

function outlineOf(
  bytes: Uint8Array,
  editype: NumberedEditype,
  interchanges: readonly InterchangeInfo[],
): Outline {
  const parts: Uint8Array[] = [];
  const kept: Kept[] = [{ at: 0, from: 0, lost: 0 }];
  const emptied = new Set<number>();
  let last = kept[0] as Kept;
  let length = 0;
  const add = (part: Uint8Array): void => {
    parts.push(part);
    length += part.length;
  };
  for (const interchange of interchanges) {
    const syntax =
      editype === 'edifact'
        ? edifactSyntax(interchange)
        : editype === 'x12'
          ? x12Syntax(bytes, interchange)
          : TRADACOMS_SYNTAX;
    if (syntax === undefined) continue;
    for (const document of interchange.documents) {
      const { range } = document;
      const segments = countSegments(bytes, range, syntax);
      // A message without its UNT stays, so the tokenizer reports it.
      if (segments === undefined) continue;
      add(bytes.subarray(last.from, range.start));
      emptied.add(length);
      add(syntax.empty(document));
      last = { at: length, from: range.end, lost: last.lost + segments - 2 };
      kept.push(last);
    }
  }
  add(bytes.subarray(last.from));
  // The EDIFACT codec keeps envelope entries in proportion to its input, so the outline gets the
  // length of the file. Line breaks after an interchange are skipped.
  if (editype === 'edifact' && length < bytes.length) {
    const first = interchanges[0];
    const unit = first === undefined ? 1 : (edifactSyntax(first)?.unit ?? 1);
    const padding = Buffer.alloc(Math.floor((bytes.length - length) / unit) * unit);
    for (let i = unit - 1; i < padding.length; i += unit) padding[i] = 0x0a;
    add(padding);
  }
  return {
    bytes: Buffer.concat(parts),
    emptied,
    inFile: (issue) => inFile(issue, kept),
  };
}

function inFile(issue: Issue, kept: readonly Kept[]): Issue {
  const { segment, offset } = issue;
  if (offset === undefined) return issue;
  const part = kept.findLast((k) => k.at <= offset) as Kept;
  const moved = { offset: part.from + offset - part.at };
  if (segment === undefined) return { ...issue, ...moved };
  const number = segment + part.lost;
  // Some messages name the position too.
  const message = issue.message
    .replace(`egment ${segment}`, `egment ${number}`)
    .replace(`byte ${offset}`, `byte ${moved.offset}`);
  return { ...issue, ...moved, segment: number, message };
}

/** What finding and emptying the documents of one interchange takes, in its charset. */
interface Syntax {
  /** Bytes per character at least: 4 in UCS-4, else 1. */
  readonly unit: number;
  readonly terminator: Uint8Array;
  readonly release?: Uint8Array;
  /** What a complete document's last segment starts with; the X12 scan lists only complete ones. */
  readonly trailer?: Uint8Array;
  /** A document with a header and a correct trailer, two segments, and nothing else. */
  readonly empty: (document: DocumentBoundary) => Uint8Array;
}

/**
 * TRADACOMS (section 9): fixed separators. An emptied message keeps its MHD reference, released
 * again, for the sequence check (Q-825); the scan read it in ISO-8859-1.
 */
const TRADACOMS_SYNTAX: Syntax = {
  unit: 1,
  terminator: Buffer.from("'"),
  release: Buffer.from('?'),
  trailer: Buffer.from('MTR'),
  empty: ({ reference = '' }) =>
    Buffer.from(`MHD=${reference.replace(/['+:?=]/g, '?$&')}'MTR=2'`, 'latin1'),
};

/** Undefined when the syntax identifier or a separator does not fit: the tokenizer reports it. */
function edifactSyntax(interchange: InterchangeInfo): Syntax | undefined {
  const { syntaxIdentifier, separators } = (interchange as EdifactInterchangeInfo).edifact;
  const { element: e, segment: s, release } = separators;
  const charset = EDIFACT_SYNTAX_IDS.find((id) => id === syntaxIdentifier && id !== 'UNOX');
  if (charset === undefined) return undefined;
  const bytesOf = (text: string): Uint8Array | undefined => {
    const result = encode(text, charset, { allow: text });
    return result.ok ? result.bytes : undefined;
  };
  const [terminator, trailer, empty] = [s, 'UNT', `UNH${e}1${s}UNT${e}2${e}1${s}`].map(bytesOf);
  const released = release === undefined ? undefined : bytesOf(release);
  if (!terminator || !trailer || !empty || (release !== undefined && !released)) return undefined;
  return {
    unit: charset === 'UNOY' ? 4 : 1,
    terminator,
    trailer,
    empty: () => empty,
    ...(released && { release: released }),
  };
}

function x12Syntax(bytes: Uint8Array, { range }: InterchangeInfo): Syntax | undefined {
  const isa = readIsa(bytes, range.start);
  if (!isa.ok) return undefined;
  const { element: e, segment: s } = isa.separators;
  return {
    unit: 1,
    terminator: Buffer.from(s, 'latin1'),
    empty: () => Buffer.from(`ST${e}X${e}1${s}SE${e}2${e}1${s}`, 'latin1'),
  };
}

/** The number of segments in a document, or undefined when its trailer is missing. */
function countSegments(bytes: Uint8Array, range: ByteRange, syntax: Syntax): number | undefined {
  const { terminator, release, trailer, unit } = syntax;
  const document = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + range.start,
    range.end - range.start,
  );
  let segments = 0;
  let start = 0;
  let from = 0;
  let last = 0;
  while (start < document.length) {
    const found = document.indexOf(terminator, from);
    const stop = found === -1 ? document.length : found;
    from = stop + 1;
    if (found !== -1 && (stop % unit !== 0 || isReleased(document, start, stop, release))) continue;
    segments++;
    last = start;
    start = stop + terminator.length;
    from = start;
  }
  if (trailer === undefined) return segments;
  while ([0x00, 0x0a, 0x0d].includes(document[last] as number) && !at(document, last, trailer)) {
    last++;
  }
  return at(document, last, trailer) ? segments : undefined;
}

const at = (document: Buffer, offset: number, text: Uint8Array): boolean =>
  document.subarray(offset, offset + text.length).equals(text);

/** True after an odd run of release characters in the segment that starts at `start`. */
function isReleased(
  document: Buffer,
  start: number,
  stop: number,
  release: Uint8Array | undefined,
): boolean {
  if (release === undefined) return false;
  let run = 0;
  for (let i = stop - release.length; i >= start && at(document, i, release); i -= release.length) {
    run++;
  }
  return run % 2 === 1;
}
