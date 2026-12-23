// X12 tokenizer (REQ-GRM-008): finds each interchange by its fixed-width ISA, splits segments on
// the separators the ISA declares, and checks the ISA/IEA, GS/GE and ST/SE envelope: counts and
// control number matches. Documents are the ST..SE byte ranges.
import type { GrammarDocument } from '@spur/grammar';
import { decode } from '../../charset/codec.ts';
import { type Charset, resolveCharset } from '../../charset/table.ts';
import type {
  DocumentBoundary,
  FunctionalGroupInfo,
  InterchangeInfo,
  TokenizeResult,
} from '../../codec.ts';
import { createIssue, type Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { FieldValue } from '../../tree/types.ts';
import { NodeBound, nodeBounds } from '../node-bound.ts';
import {
  elementValue,
  fieldIdAt,
  positionalId,
  type RecordDefs,
  recordDefs,
  setOwn,
  structureRecordIds,
} from './fields.ts';
import { ISA_LENGTH, readIsa, type X12Separators } from './isa.ts';

/**
 * Most bytes one segment may have, terminator excluded. X12 segments are far shorter; the bound
 * keeps untrusted input from building one huge string (SPEC-Q-175).
 */
export const MAX_X12_SEGMENT_BYTES = 65_536;

/** Most characters one element may have (SPEC-Q-175). */
export const MAX_X12_ELEMENT_LENGTH = 16_384;

/**
 * Most issues the tokenizer keeps; later ones are counted into one summary issue carrying the
 * worst severity and the first suppressed position, so hostile input cannot grow the list without
 * bound (SPEC-Q-175).
 */
export const MAX_X12_ISSUES = 1000;

/** Lower limits for one tokenize call; values above the defaults are ignored. */
export interface X12Limits {
  readonly maxSegmentBytes?: number;
  readonly maxElementLength?: number;
  /** Most nodes the tree built from the tokens may hold, root included; `MAX_TREE_NODES` at most. */
  readonly maxNodes?: number;
}

/** Envelope segment tags; everything else is document content. */
export const X12_ENVELOPE_TAGS: ReadonlySet<string> = new Set([
  'ISA',
  'GS',
  'ST',
  'SE',
  'GE',
  'IEA',
]);

const TAG = /^[A-Z0-9]{2,3}$/;

// The WHATWG TextDecoder is a global in Node 24; edi-core compiles without DOM or Node types.
// ASCII bytes decode the same in UTF-8, into one-byte strings.
const asciiDecoder = new (
  globalThis as unknown as {
    TextDecoder: new (label: 'utf-8') => { decode(b: Uint8Array): string };
  }
).TextDecoder('utf-8');
const DIGITS = /^\d+$/;
/** Bytes `String.prototype.trim` removes in ASCII: tab, line feed, vertical tab, form feed, CR, space. */
const WHITE_SPACE: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);
const CR = 0x0d;
const LF = 0x0a;

/** One segment as split: tag, raw element texts, and where it sits. */
interface Segment {
  readonly tag: string;
  readonly elements: readonly string[];
  /** 1-based segment number in the input. */
  readonly number: number;
  readonly offset: number;
  /** Offset just past the terminator. */
  readonly end: number;
}

interface OpenGroup {
  readonly header: Segment;
  readonly token: RecordToken;
  documents: number;
}

interface OpenDocument {
  readonly header: Segment;
  segments: number;
}

/** Numeric control values match by value, so `0001` equals `1`. */
const sameNumber = (a: string, b: string): boolean =>
  DIGITS.test(a) && DIGITS.test(b)
    ? a.replace(/^0+(?=\d)/, '') === b.replace(/^0+(?=\d)/, '')
    : a === b;

/** Removes the ISA padding: trailing spaces. */
const unpad = (text: string): string => text.replace(/ +$/, '');

export interface X12TokenizeResult extends TokenizeResult {
  readonly interchanges: InterchangeInfo[];
}

/**
 * Tokenizes an X12 input with one or more interchanges. Never throws on bad input.
 *
 * `records` is a single-pass lazy iterable: segments are split as it is pulled, so tokenizing holds
 * the input and one segment at a time (REQ-GRM-005; the tree built from them is not counted,
 * SPEC-Q-191).
 *
 * The iterable is single-pass: every iterator shares one cursor, so a second loop continues where
 * the first stopped and yields nothing once the records are drained. Copy them into an array to
 * read them twice. Reading `issues` or `interchanges` before the records are exhausted tokenizes
 * the rest at once and keeps those records for the iterable.
 */
export function tokenizeX12(
  input: Uint8Array,
  grammar: GrammarDocument,
  limits: X12Limits = {},
): X12TokenizeResult {
  return new LazyResult(new X12Tokenizer(input, grammar, limits));
}

/** The grammar of an envelope scan: no structure and no records, the default charset. */
const SCAN_GRAMMAR: GrammarDocument = {
  grammar: 1,
  editype: 'x12',
  messageType: 'ENVELOPE_SCAN',
  version: 1,
  structure: [],
  records: {},
};

/**
 * The interchanges of an X12 input with their functional groups and transaction sets as byte
 * ranges, plus the ISA, IEA, GS and GE values, without building record tokens or trees (WP-113,
 * REQ-ENG-008). The same pass as `tokenizeX12`, so on well-formed input the boundaries are the
 * ones a full parse finds; but only envelope segments (ISA, GS, ST, SE, GE, IEA) are decoded and
 * split, every other segment is found by its terminator and read for its tag alone. It is a cheap
 * pass, not a check: it has no node cap, and a body segment the tokenizer would drop (an element
 * over `MAX_X12_ELEMENT_LENGTH`, bytes the charset does not define) still counts. Envelope values
 * are read as ASCII, or as UTF-8 where a segment holds other bytes.
 */
export function scanX12Envelope(input: Uint8Array): InterchangeInfo[] {
  const tokenizer = new X12Tokenizer(input, SCAN_GRAMMAR, {}, true);
  for (const _ of tokenizer.run());
  return tokenizer.interchanges;
}

/** Pulls records from the tokenizer on demand; see `tokenizeX12`. */
class LazyResult implements X12TokenizeResult {
  readonly #tokenizer: X12Tokenizer;
  readonly #source: Iterator<RecordToken>;
  /** Records tokenized early because `issues` or `interchanges` was read first. */
  #buffer: RecordToken[] = [];
  #next = 0;
  #done = false;
  readonly records: Iterable<RecordToken>;

  constructor(tokenizer: X12Tokenizer) {
    this.#tokenizer = tokenizer;
    this.#source = tokenizer.run();
    this.records = { [Symbol.iterator]: () => this.#pull() };
  }

  get issues(): Issue[] {
    this.#finish();
    return this.#tokenizer.issues;
  }

  get interchanges(): InterchangeInfo[] {
    this.#finish();
    return this.#tokenizer.interchanges;
  }

  *#pull(): Generator<RecordToken, void, undefined> {
    for (;;) {
      if (this.#next < this.#buffer.length) {
        yield this.#buffer[this.#next++] as RecordToken;
        continue;
      }
      this.#buffer = [];
      this.#next = 0;
      if (this.#done) return;
      const step = this.#source.next();
      if (step.done === true) {
        this.#done = true;
        return;
      }
      yield step.value;
    }
  }

  #finish(): void {
    if (this.#done) return;
    for (let step = this.#source.next(); step.done !== true; step = this.#source.next()) {
      this.#buffer.push(step.value);
    }
    this.#done = true;
  }
}

class X12Tokenizer {
  readonly #input: Uint8Array;
  readonly #grammar: GrammarDocument;
  readonly #defs: RecordDefs;
  /**
   * Envelope records go into the token stream only when the grammar's structure names them
   * (SPEC-Q-175); ISA11 and ISA16 keep the separators the input used.
   */
  readonly #inTree: ReadonlySet<string>;
  readonly #charset: Charset;
  /**
   * True when the whole input is ASCII: segments are then decoded on their own by the fast
   * decoder, and no text copy of the whole input is ever made (REQ-GRM-005, SPEC-Q-191).
   */
  readonly #ascii: boolean;
  readonly interchanges: InterchangeInfo[] = [];
  readonly issues: Issue[] = [];
  readonly #maxSegmentBytes: number;
  readonly #maxElementLength: number;
  /** Issues past MAX_X12_ISSUES: how many, the first one, and the worst severity. */
  #suppressed:
    | {
        count: number;
        first: Issue;
        at: { readonly number: number; readonly offset: number };
        severity: Issue['severity'];
      }
    | undefined;
  #segments = 0;
  /**
   * SPEC-Q-183: the most nodes the record tokens so far can add, groups they open included, so
   * the tree stays within the tree contract node limit (Q-122).
   */
  readonly #nodes: NodeBound;
  #pos = 0;
  #stopped = false;
  /** Per-tag counters for envelope node paths (SPEC-Q-175). */
  readonly #seen = new Map<string, number>();
  /** Envelope scan (WP-113): no record tokens, and body segments are not decoded. */
  readonly #scan: boolean;

  constructor(input: Uint8Array, grammar: GrammarDocument, limits: X12Limits, scan = false) {
    this.#scan = scan;
    this.#maxSegmentBytes = Math.min(limits.maxSegmentBytes ?? Infinity, MAX_X12_SEGMENT_BYTES);
    this.#maxElementLength = Math.min(limits.maxElementLength ?? Infinity, MAX_X12_ELEMENT_LENGTH);
    this.#nodes = new NodeBound(nodeBounds(grammar.structure ?? []), limits.maxNodes);
    this.#input = input;
    this.#grammar = grammar;
    this.#defs = recordDefs(grammar);
    this.#inTree = structureRecordIds(grammar);
    this.#charset = resolveCharset(grammar.syntax?.charset);
    // A scan decodes envelope segments only and checks each one for ASCII on its own.
    this.#ascii = !scan && input.every((b) => b < 0x80);
  }

  /** Yields the record tokens in input order; issues and interchanges are complete at the end. */
  *run(): Generator<RecordToken, void, undefined> {
    const input = this.#input;
    if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) this.#pos = 3;
    this.#skipWhitespace();
    if (this.#pos >= input.length) {
      // The first issue, so it never counts against MAX_X12_ISSUES.
      this.issues.push({
        code: 'PARSE_SYNTAX',
        severity: 'error',
        message: 'The input holds no X12 interchange',
        offset: this.#pos,
      });
    }
    while (this.#pos < input.length && !this.#stopped) {
      yield* this.#interchange();
      this.#skipWhitespace();
    }
    this.#flushSuppressed();
  }

  #skipWhitespace(): void {
    const input = this.#input;
    while (this.#pos < input.length) {
      const b = input[this.#pos];
      if (b !== CR && b !== LF && b !== 0x20 && b !== 0x09) break;
      this.#pos++;
    }
  }

  *#interchange(): Generator<RecordToken, void, undefined> {
    const start = this.#pos;
    const isa = readIsa(this.#input, start);
    if (!isa.ok) {
      this.#envelope(isa.reason, 'ISA', this.#segments + 1, start, true);
      this.#stopped = true;
      return;
    }
    const seps = isa.separators;
    const isaSegment: Segment = {
      tag: 'ISA',
      elements: isa.elements,
      number: ++this.#segments,
      offset: start,
      end: start + ISA_LENGTH,
    };
    this.#pos = isaSegment.end;
    const header = this.#envelopeToken(isaSegment, isa.elements.map(unpad));
    const isaToken = this.#scan
      ? undefined
      : this.#emit(isaSegment, seps, isa.elements.map(unpad), true);
    if (isaToken !== undefined) yield isaToken;
    const groups: FunctionalGroupInfo[] = [];
    const documents: DocumentBoundary[] = [];
    let group: OpenGroup | undefined;
    let doc: OpenDocument | undefined;
    let trailer: RecordToken | undefined;
    let end = isaSegment.end;

    const closeDocument = (at: Segment, missing: boolean): void => {
      if (doc === undefined) return;
      if (missing) this.#envelope('Transaction set has no SE trailer', 'SE', at.number, at.offset);
      doc = undefined;
    };
    const closeGroup = (at: Segment): void => {
      if (group === undefined) return;
      closeDocument(at, true);
      this.#envelope('Functional group has no GE trailer', 'GE', at.number, at.offset);
      groups.push({ range: { start: group.header.offset, end: at.offset }, header: group.token });
      group = undefined;
    };

    while (!this.#stopped) {
      const segment = this.#nextSegment(seps);
      if (segment === undefined) break;
      if (segment.tag === 'ISA') {
        // A new interchange before IEA: report, and let the caller start over at this ISA.
        this.#pos = segment.offset;
        this.#segments--;
        break;
      }
      end = segment.end;
      if (doc !== undefined) doc.segments++;
      const record = this.#scan ? undefined : this.#emit(segment, seps);
      if (record !== undefined) yield record;
      if (this.#stopped) break;
      switch (segment.tag) {
        case 'GS': {
          closeGroup(segment);
          const token = this.#envelopeToken(segment, segment.elements);
          group = { header: segment, token, documents: 0 };
          break;
        }
        case 'ST': {
          closeDocument(segment, true);
          if (group === undefined) {
            this.#envelope(
              'Transaction set is outside a functional group',
              'ST',
              segment.number,
              segment.offset,
            );
          } else {
            group.documents++;
          }
          doc = { header: segment, segments: 1 };
          this.#checkTransactionSet(segment);
          break;
        }
        case 'SE': {
          if (doc === undefined) {
            this.#envelope('SE without a matching ST', 'SE', segment.number, segment.offset);
            break;
          }
          this.#checkCount(segment, 'segments', doc.segments, 'SE');
          this.#checkReference(segment, doc.header, 'SE', 'ST', false);
          documents.push({
            range: { start: doc.header.offset, end: segment.end },
            ...this.#documentIds(doc.header),
            ...(group === undefined ? {} : { group: groups.length }),
          });
          doc = undefined;
          break;
        }
        case 'GE': {
          if (group === undefined) {
            this.#envelope('GE without a matching GS', 'GE', segment.number, segment.offset);
            break;
          }
          closeDocument(segment, true);
          this.#checkCount(segment, 'transaction sets', group.documents, 'GE');
          this.#checkReference(segment, group.header, 'GE', 'GS', true);
          groups.push({
            range: { start: group.header.offset, end: segment.end },
            header: group.token,
            trailer: this.#envelopeToken(segment, segment.elements),
          });
          group = undefined;
          break;
        }
        case 'IEA': {
          closeGroup(segment);
          this.#checkCount(segment, 'functional groups', groups.length, 'IEA');
          this.#checkReference(segment, isaSegment, 'IEA', 'ISA', true);
          trailer = this.#envelopeToken(segment, segment.elements);
          break;
        }
        default:
          if (doc === undefined) {
            this.#envelope(
              `Segment ${segment.tag} is outside a transaction set`,
              segment.tag,
              segment.number,
              segment.offset,
            );
          }
      }
      if (trailer !== undefined) break;
    }
    if (trailer === undefined && !this.#stopped) {
      const at = this.#segments + 1;
      if (group !== undefined) {
        if (doc !== undefined) this.#envelope('Transaction set has no SE trailer', 'SE', at, end);
        this.#envelope('Functional group has no GE trailer', 'GE', at, end);
        groups.push({ range: { start: group.header.offset, end }, header: group.token });
      } else if (doc !== undefined) {
        this.#envelope('Transaction set has no SE trailer', 'SE', at, end);
      }
      this.#envelope('Interchange has no IEA trailer', 'IEA', at, end);
    }
    this.interchanges.push({
      range: { start, end },
      header,
      ...(trailer === undefined ? {} : { trailer }),
      groups,
      documents,
    });
  }

  /**
   * The next segment, or undefined at the end of the input or after a fatal problem. Bad segments
   * are reported and skipped in a loop, so any number of them in a row costs no stack.
   */
  #nextSegment(seps: X12Separators): Segment | undefined {
    const input = this.#input;
    const terminator = seps.segment.charCodeAt(0);
    for (;;) {
      // Line breaks after terminators are tolerated (unless a line break is the terminator).
      while (this.#pos < input.length) {
        const b = input[this.#pos];
        if (b === terminator || (b !== CR && b !== LF)) break;
        this.#pos++;
      }
      const start = this.#pos;
      if (start >= input.length) return undefined;
      let stop = input.indexOf(terminator, start);
      const missing = stop === -1;
      if (missing) stop = input.length;
      const number = ++this.#segments;
      if (stop - start > this.#maxSegmentBytes) {
        this.#syntax(
          `Segment ${number} is longer than ${this.#maxSegmentBytes} bytes`,
          start,
          number,
          true,
        );
        this.#stopped = true;
        return undefined;
      }
      this.#pos = missing ? stop : stop + 1;
      let bodyEnd = stop;
      if (terminator === LF && bodyEnd > start && input[bodyEnd - 1] === CR) bodyEnd--;
      if (this.#scan) {
        const body = this.#scanBody(start, bodyEnd, seps, missing);
        if (body === null) return undefined;
        if (body !== undefined) {
          if (missing) this.#syntax(`Segment ${number} has no segment terminator`, start, number);
          if (!TAG.test(body)) {
            this.#syntax(`Segment ${number} does not start with a valid segment id`, start, number);
            continue;
          }
          return { tag: body, elements: [], number, offset: start, end: this.#pos };
        }
      }
      let text: string;
      try {
        const body = input.subarray(start, bodyEnd);
        const ascii = this.#ascii || (this.#scan && body.every((b) => b < 0x80));
        text = ascii ? asciiDecoder.decode(body) : decode(body, this.#charset);
      } catch {
        this.#syntax(`Segment ${number} is not valid ${this.#charset.id}`, start, number);
        continue;
      }
      if (missing) {
        if (text.trim() === '') return undefined;
        this.#syntax(`Segment ${number} has no segment terminator`, start, number);
      }
      const elements = text.split(seps.element);
      const tag = elements[0] as string;
      if (!TAG.test(tag)) {
        this.#syntax(`Segment ${number} does not start with a valid segment id`, start, number);
        continue;
      }
      if (elements.some((e) => e.length > this.#maxElementLength)) {
        this.#syntax(
          `Segment ${number} has an element longer than ${this.#maxElementLength} characters`,
          start,
          number,
        );
        continue;
      }
      return { tag, elements: elements.slice(1), number, offset: start, end: this.#pos };
    }
  }

  /**
   * In a scan, the tag of the body segment in `[start, end)` read from its bytes, so it is never
   * decoded or split; undefined for an envelope segment, which is read in full; null for nothing
   * but white space after the last terminator, which ends the input.
   */
  #scanBody(
    start: number,
    end: number,
    seps: X12Separators,
    missing: boolean,
  ): string | null | undefined {
    const input = this.#input;
    if (missing && input.subarray(start, end).every((b) => WHITE_SPACE.has(b))) return null;
    const element = seps.element.charCodeAt(0);
    let tagEnd = start;
    while (tagEnd < end && tagEnd - start < 4 && input[tagEnd] !== element) tagEnd++;
    const tag = String.fromCharCode(...input.subarray(start, tagEnd));
    return X12_ENVELOPE_TAGS.has(tag) ? undefined : tag;
  }

  /**
   * Adds the record token when the segment belongs in the tree. ISA elements are `raw`: ISA11 and
   * ISA16 hold separators, which must not split them.
   */
  #emit(
    segment: Segment,
    seps: X12Separators,
    values = segment.elements,
    raw = false,
  ): RecordToken | undefined {
    this.#seen.set(segment.tag, (this.#seen.get(segment.tag) ?? 0) + 1);
    if (X12_ENVELOPE_TAGS.has(segment.tag) && !this.#inTree.has(segment.tag)) return undefined;
    if (!this.#nodes.take(segment.tag)) {
      this.#report(
        {
          code: 'PARSE_STRUCTURE',
          severity: 'error',
          message: `Segment ${segment.number}, byte ${segment.offset} makes the tree hold more than ${this.#nodes.max} nodes; the rest is not read`,
          segment: segment.number,
          offset: segment.offset,
        },
        segment,
        true,
      );
      this.#stopped = true;
      return undefined;
    }
    const defs = this.#defs.get(segment.tag);
    const fields: Record<string, FieldValue> = {};
    values.forEach((text, i) => {
      const value = raw ? text || undefined : elementValue(text, defs?.[i], seps);
      if (value !== undefined) setOwn(fields, fieldIdAt(defs, segment.tag, i + 1), value);
    });
    return { id: segment.tag, fields, segment: segment.number, offset: segment.offset };
  }

  /**
   * Envelope headers and trailers in `InterchangeInfo` are keyed by position (`ISA06`, `GS02`)
   * whatever the grammar calls the fields, so `x12EnvelopeInfo` can read them.
   */
  #envelopeToken(segment: Segment, values: readonly string[]): RecordToken {
    const fields: Record<string, FieldValue> = {};
    values.forEach((text, i) => {
      if (text !== '') setOwn(fields, positionalId(segment.tag, i + 1), text);
    });
    return { id: segment.tag, fields, segment: segment.number, offset: segment.offset };
  }

  #documentIds(header: Segment): { messageType?: string; reference?: string } {
    const [type, reference] = header.elements;
    return {
      ...(type === undefined || type === '' ? {} : { messageType: type }),
      ...(reference === undefined || reference === '' ? {} : { reference }),
    };
  }

  /** Node path of the latest `tag` segment, counted over the input (SPEC-Q-175). */
  #path(tag: string): string {
    return `${tag}[${this.#seen.get(tag) ?? 1}]`;
  }

  /**
   * CR-028: when the grammar names its transaction set id, an ST whose ST01 differs is a
   * `PARSE_STRUCTURE` issue at the `codes` strictness, located at that ST so it belongs to that
   * transaction set alone. The set is still read; an error severity fails it downstream.
   */
  #checkTransactionSet(header: Segment): void {
    const expected = this.#grammar.syntax?.transactionSetId;
    if (expected === undefined || header.elements[0] === expected) return;
    this.#report(
      createIssue(
        'envelope.transactionSetMismatch',
        { recordId: 'ST', transactionSetId: expected },
        { nodePath: this.#path('ST'), segment: header.number, offset: header.offset },
        { grammar: this.#grammar },
      ),
      header,
      false,
    );
  }

  #checkCount(trailer: Segment, counted: string, actual: number, tag: string): void {
    const stated = trailer.elements[0] ?? '';
    if (DIGITS.test(stated) && sameNumber(stated, String(actual))) return;
    this.#report(
      createIssue(
        'envelope.countMismatch',
        { recordId: tag, counted },
        { nodePath: this.#path(tag), segment: trailer.number, offset: trailer.offset },
        { grammar: this.#grammar },
      ),
      trailer,
      false,
    );
  }

  /** Compares the trailer's control number (element 2) with the header's. */
  #checkReference(
    trailer: Segment,
    header: Segment,
    tag: string,
    headerTag: string,
    numeric: boolean,
  ): void {
    const stated = trailer.elements[1] ?? '';
    const index = headerTag === 'ISA' ? 12 : headerTag === 'GS' ? 5 : 1;
    const expected = unpad(header.elements[index] ?? '');
    const same = numeric ? sameNumber(stated, expected) : stated === expected;
    if (same && stated !== '') return;
    this.#report(
      createIssue(
        'envelope.referenceMismatch',
        { recordId: tag, header: headerTag },
        { nodePath: this.#path(tag), segment: trailer.number, offset: trailer.offset },
        { grammar: this.#grammar },
      ),
      trailer,
      false,
    );
  }

  /** Keeps `issue`, or counts it into the summary once MAX_X12_ISSUES are kept (SPEC-Q-175). */
  #report(
    issue: Issue,
    at: { readonly number: number; readonly offset: number },
    stops: boolean,
  ): void {
    // The issue that stops reading is always kept, so the reason the rest was not read shows.
    if (stops || this.issues.length < MAX_X12_ISSUES) {
      this.issues.push(issue);
      return;
    }
    const suppressed = this.#suppressed;
    if (suppressed === undefined) {
      this.#suppressed = { count: 1, first: issue, at, severity: issue.severity };
      return;
    }
    suppressed.count++;
    if (issue.severity === 'error') suppressed.severity = 'error';
  }

  /** Adds the summary of suppressed issues, if any, as the last issue. */
  #flushSuppressed(): void {
    const suppressed = this.#suppressed;
    if (suppressed === undefined) return;
    this.#suppressed = undefined;
    const { at } = suppressed;
    this.issues.push({
      code: suppressed.first.code,
      severity: suppressed.severity,
      message: `${suppressed.count} further issues were suppressed after the first ${MAX_X12_ISSUES}, from segment ${at.number}, byte ${at.offset}`,
      segment: at.number,
      offset: at.offset,
    });
  }

  #envelope(
    message: string,
    recordId: string,
    segment: number,
    offset: number,
    stops = false,
  ): void {
    this.#report(
      { code: 'ENVELOPE_INVALID', severity: 'error', message, recordId, segment, offset },
      { number: segment, offset },
      stops,
    );
  }

  #syntax(message: string, offset: number, segment: number, stops = false): void {
    this.#report(
      { code: 'PARSE_SYNTAX', severity: 'error', message, segment, offset },
      { number: segment, offset },
      stops,
    );
  }
}
