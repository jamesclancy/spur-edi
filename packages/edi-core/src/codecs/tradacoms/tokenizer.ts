// TRADACOMS tokenizer (section 9 "TRADACOMS", Q-741, Q-825): splits segments at the fixed
// separators with the release character, and checks the STX..END transmission, the optional
// BAT..EOB batches (functional groups, no count) and the MHD..MTR messages (documents): MTR
// segment counts, the END message count and the 1..n MHD message reference sequence.
import { SpurError } from '@spur/domain';
import type { Field, GrammarDocument } from '@spur/grammar';
import iconv from 'iconv-lite';
import { decode } from '../../charset/codec.ts';
import { type Charset, resolveCharset } from '../../charset/table.ts';
import type {
  DocumentBoundary,
  FunctionalGroupInfo,
  InterchangeInfo,
  TokenizeResult,
} from '../../codec.ts';
import { createIssue, type Issue, type IssueKind } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { FieldValue } from '../../tree/types.ts';
import { IssueLog, MAX_CODEC_ISSUES } from '../issue-log.ts';
import { NodeBound, nodeBounds } from '../node-bound.ts';
import {
  componentId,
  fieldIdAt,
  positionalId,
  type RecordDefs,
  recordDefs,
  setOwn,
  structureRecordIds,
} from '../x12/fields.ts';
import {
  findTerminator,
  type SplitSegment,
  splitSegment,
  TAG,
  TRADACOMS_ENVELOPE_TAGS,
} from './syntax.ts';

/**
 * Most bytes one segment may have, terminator excluded. TRADACOMS segments are far shorter; the
 * bound keeps untrusted input from building one huge string, as in the X12 codec.
 */
export const MAX_TRADACOMS_SEGMENT_BYTES = 65_536;

/** The charset when the grammar names none (WP-702). */
export const DEFAULT_TRADACOMS_CHARSET = 'ISO-8859-1';

export interface TradacomsLimits {
  readonly maxSegmentBytes?: number;
  /** Most nodes the tree built from the tokens may hold, root included; `MAX_TREE_NODES` at most. */
  readonly maxNodes?: number;
}

// The WHATWG TextDecoder is a global in Node 24; edi-core compiles without DOM or Node types.
const asciiDecoder = new (
  globalThis as unknown as {
    TextDecoder: new (label: 'utf-8') => { decode(b: Uint8Array): string };
  }
).TextDecoder('utf-8');
const CR = 0x0d;
const LF = 0x0a;
const EQUALS = 0x3d;
const DIGITS = /^\d+$/;
const WHITE_SPACE: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);

interface Segment extends SplitSegment {
  /** 1-based segment number in the input. */
  readonly number: number;
  readonly offset: number;
  /** Offset just past the terminator. */
  readonly end: number;
}

interface Transmission {
  readonly start: number;
  readonly header: RecordToken;
  end: number;
  messages: number;
  readonly groups: FunctionalGroupInfo[];
  readonly documents: DocumentBoundary[];
}

/** The grammar's charset, ISO-8859-1 by default; it must encode the special characters as ASCII. */
export function tradacomsCharset(grammar: GrammarDocument): Charset {
  const charset = resolveCharset(grammar.syntax?.charset ?? DEFAULT_TRADACOMS_CHARSET);
  const probe = iconv.encode("'+:?=", charset.encoding, { addBOM: false });
  if (probe.toString('latin1') !== "'+:?=") {
    throw new SpurError('GRAMMAR_INVALID', `Charset ${charset.id} cannot carry TRADACOMS syntax`, {
      details: { charset: charset.id },
    });
  }
  return charset;
}

/** An element's value: a string, or components by sub-field id; undefined when empty. */
function elementValue(
  components: readonly string[],
  def: Field | undefined,
): FieldValue | undefined {
  const composite = def !== undefined && 'composite' in def ? def.composite : undefined;
  if (composite === undefined && components.length === 1) return components[0] || undefined;
  const out: Record<string, string> = {};
  components.forEach((part, i) => {
    if (part !== '') setOwn(out, composite?.[i]?.id ?? componentId(i + 1), part);
  });
  return Object.keys(out).length === 0 ? undefined : out;
}

/** A number as read matches by value, so `0003` equals `3`. */
const isCount = (text: string | undefined, n: number): boolean =>
  text !== undefined && DIGITS.test(text) && Number(text) === n;

/**
 * Tokenizes a TRADACOMS input. Never throws on bad input. `records` is a single-pass lazy
 * iterable, so tokenizing holds the input and one segment at a time (REQ-GRM-005); reading
 * `issues` or `interchanges` first tokenizes the rest at once and keeps those records.
 * An input without `STX` is read as bare messages, as a document range is: messages are checked,
 * but no transmission counts or sequence apply and no interchange is returned.
 */
export function tokenizeTradacoms(
  input: Uint8Array,
  grammar: GrammarDocument,
  limits: TradacomsLimits = {},
): TokenizeResult & { readonly interchanges: InterchangeInfo[] } {
  const tokenizer = new Tokenizer(input, grammar, limits, false);
  const source = tokenizer.run();
  let buffer: RecordToken[] = [];
  let done = false;
  const finish = (): void => {
    if (done) return;
    for (let step = source.next(); step.done !== true; step = source.next())
      buffer.push(step.value);
    done = true;
  };
  function* pull(): Generator<RecordToken, void, undefined> {
    for (;;) {
      if (buffer.length > 0) {
        const kept = buffer;
        buffer = [];
        yield* kept;
        continue;
      }
      if (done) return;
      const step = source.next();
      if (step.done === true) {
        done = true;
        return;
      }
      yield step.value;
    }
  }
  return {
    records: { [Symbol.iterator]: pull },
    get issues() {
      finish();
      return tokenizer.log.issues;
    },
    get interchanges() {
      finish();
      return tokenizer.interchanges;
    },
  };
}

const SCAN_GRAMMAR: GrammarDocument = {
  grammar: 1,
  editype: 'tradacoms',
  messageType: 'ENVELOPE_SCAN',
  version: 1,
  structure: [],
  records: {},
};

/**
 * The transmissions of a TRADACOMS input with their batches and messages as byte ranges, without
 * record tokens or trees (REQ-ENG-008). The same pass as `tokenizeTradacoms`, but only envelope
 * segments are decoded and split; every other segment is read for its tag alone.
 */
export function scanTradacomsEnvelope(input: Uint8Array): InterchangeInfo[] {
  return scanTradacomsWithIssues(input).interchanges;
}

/** The envelope scan with the issues it found, for tests that compare it with the tokenizer. */
export function scanTradacomsWithIssues(input: Uint8Array): {
  interchanges: InterchangeInfo[];
  issues: Issue[];
} {
  const tokenizer = new Tokenizer(input, SCAN_GRAMMAR, {}, true);
  for (const _ of tokenizer.run());
  return { interchanges: tokenizer.interchanges, issues: tokenizer.log.issues };
}

class Tokenizer {
  readonly log = new IssueLog();
  readonly interchanges: InterchangeInfo[] = [];
  readonly #input: Uint8Array;
  readonly #grammar: GrammarDocument;
  readonly #defs: RecordDefs;
  readonly #inTree: ReadonlySet<string>;
  readonly #charset: Charset;
  readonly #ascii: boolean;
  readonly #scan: boolean;
  readonly #maxSegmentBytes: number;
  readonly #nodes: NodeBound;
  /** Per-tag counts over the input, for envelope node paths. */
  readonly #seen = new Map<string, number>();
  #pos = 0;
  #segments = 0;
  #stopped = false;
  #tx: Transmission | undefined;
  #batch: { segment: Segment; token: RecordToken } | undefined;
  #msg: { segment: Segment; segments: number } | undefined;
  /** True once an STX was read: message segments outside STX..END are then reported. */
  #transmissions = false;
  /** Message segments before the first STX, reported if one follows; then how many more. */
  #held: Array<{ tag: string; number: number; offset: number }> = [];
  #heldMore = 0;

  constructor(input: Uint8Array, grammar: GrammarDocument, limits: TradacomsLimits, scan: boolean) {
    this.#input = input;
    this.#grammar = grammar;
    this.#scan = scan;
    this.#defs = recordDefs(grammar);
    this.#inTree = structureRecordIds(grammar);
    this.#charset = tradacomsCharset(grammar);
    this.#ascii = !scan && input.every((b) => b < 0x80);
    this.#maxSegmentBytes = Math.min(
      limits.maxSegmentBytes ?? Infinity,
      MAX_TRADACOMS_SEGMENT_BYTES,
    );
    this.#nodes = new NodeBound(nodeBounds(grammar.structure ?? []), limits.maxNodes);
  }

  *run(): Generator<RecordToken, void, undefined> {
    const input = this.#input;
    if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) this.#pos = 3;
    const first = this.#pos;
    while (!this.#stopped) {
      const segment = this.#next();
      if (segment === undefined) break;
      this.#seen.set(segment.tag, (this.#seen.get(segment.tag) ?? 0) + 1);
      if (this.#msg !== undefined) this.#msg.segments++;
      const token = this.#scan ? undefined : this.#emit(segment);
      if (token !== undefined) yield token;
      if (this.#stopped) break;
      this.#envelope(segment);
    }
    if (this.#segments === 0) {
      this.log.push({
        code: 'PARSE_SYNTAX',
        severity: 'error',
        message: 'The input holds no TRADACOMS segment',
        offset: first,
      });
    }
    if (!this.#stopped) this.#finish();
  }

  /** The envelope checks of one segment. */
  #envelope(segment: Segment): void {
    const tx = this.#tx;
    if (tx === undefined && (segment.tag === 'MHD' || this.#msg !== undefined)) {
      this.#outside(segment);
    }
    if (tx !== undefined && segment.tag !== 'STX') tx.end = segment.end;
    switch (segment.tag) {
      case 'STX':
        this.#closeTransmission(segment);
        this.#flushOutside();
        if (segment.elements[0]?.[1] !== '1') {
          this.#invalid('STX names a syntax version other than 1', segment);
        }
        this.#tx = {
          start: segment.offset,
          header: this.#token(segment),
          end: segment.end,
          messages: 0,
          groups: [],
          documents: [],
        };
        break;
      case 'BAT':
        this.#closeMessage(segment);
        this.#closeBatch(segment);
        if (tx === undefined) this.#invalid('BAT is outside a transmission', segment);
        this.#batch = { segment, token: this.#token(segment) };
        break;
      case 'EOB':
        this.#closeMessage(segment);
        if (this.#batch === undefined) this.#invalid('EOB without a matching BAT', segment);
        else this.#closeBatch(segment, segment);
        break;
      case 'MHD':
        this.#closeMessage(segment);
        this.#msg = { segment, segments: 1 };
        if (tx !== undefined) {
          tx.messages++;
          if (!isCount(segment.elements[0]?.[0], tx.messages)) {
            this.#catalogue('envelope.sequenceMismatch', segment, {});
          }
        }
        break;
      case 'MTR': {
        const msg = this.#msg;
        if (msg === undefined) {
          this.#invalid('MTR without a matching MHD', segment);
          break;
        }
        if (!isCount(segment.elements[0]?.[0], msg.segments)) {
          this.#catalogue('envelope.countMismatch', segment, { counted: 'segments' });
        }
        this.#msg = undefined;
        if (tx === undefined) break;
        const [ref, type] = msg.segment.elements;
        const [code, version] = type ?? [];
        const reference = ref?.[0];
        tx.documents.push({
          range: { start: msg.segment.offset, end: segment.end },
          ...(code ? { messageType: version ? `${code}_${version}` : code } : {}),
          ...(reference ? { reference } : {}),
          ...(this.#batch === undefined ? {} : { group: tx.groups.length }),
        });
        break;
      }
      case 'END':
        this.#closeMessage(segment);
        this.#closeBatch(segment);
        if (tx === undefined) {
          this.#invalid('END without a matching STX', segment);
          break;
        }
        if (!isCount(segment.elements[0]?.[0], tx.messages)) {
          this.#catalogue('envelope.countMismatch', segment, { counted: 'messages' });
        }
        this.#pushTransmission(tx, this.#token(segment));
        break;
      default:
        if (this.#msg === undefined) {
          this.#invalid(`Segment ${segment.tag} is outside a message`, segment);
        }
    }
  }

  /**
   * A message segment outside STX..END. Once the input has a transmission it is ENVELOPE_INVALID;
   * before the first STX it is held, since an input without STX is bare messages (a document
   * range), and reported when an STX follows.
   */
  #outside(segment: Segment): void {
    const at = { tag: segment.tag, number: segment.number, offset: segment.offset };
    if (this.#transmissions) this.#outsideIssue(at);
    else if (this.#held.length <= MAX_CODEC_ISSUES) this.#held.push(at);
    else this.#heldMore++;
  }

  #flushOutside(): void {
    if (this.#transmissions) return;
    this.#transmissions = true;
    for (const at of this.#held) this.#outsideIssue(at);
    const last = this.#held.at(-1);
    for (; this.#heldMore > 0; this.#heldMore--) if (last) this.#outsideIssue(last);
    this.#held = [];
  }

  #outsideIssue(at: { tag: string; number: number; offset: number }): void {
    this.log.push({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      message: `Segment ${at.tag} is outside a transmission`,
      recordId: at.tag,
      segment: at.number,
      offset: at.offset,
    });
  }

  /** Closes what is open when the input ends, each with its missing trailer reported. */
  #finish(): void {
    const at = { number: this.#segments + 1, offset: this.#pos };
    this.#closeMessage(at);
    this.#closeBatch(at);
    this.#closeTransmission(at);
  }

  #closeMessage(at: { number: number; offset: number }): void {
    if (this.#msg === undefined) return;
    this.#msg = undefined;
    this.#missing('Message has no MTR trailer', 'MTR', at);
  }

  /** Closes the open batch, with its EOB, or else reporting it missing. */
  #closeBatch(at: { number: number; offset: number }, trailer?: Segment): void {
    const batch = this.#batch;
    if (batch === undefined) return;
    this.#batch = undefined;
    if (trailer === undefined) this.#missing('Batch has no EOB trailer', 'EOB', at);
    this.#tx?.groups.push({
      range: { start: batch.segment.offset, end: trailer?.end ?? at.offset },
      header: batch.token,
      ...(trailer === undefined ? {} : { trailer: this.#token(trailer) }),
    });
  }

  #closeTransmission(at: { number: number; offset: number }): void {
    const tx = this.#tx;
    if (tx === undefined) return;
    this.#missing('Transmission has no END trailer', 'END', at);
    this.#pushTransmission(tx);
  }

  #pushTransmission(tx: Transmission, trailer?: RecordToken): void {
    this.#tx = undefined;
    this.interchanges.push({
      range: { start: tx.start, end: tx.end },
      header: tx.header,
      ...(trailer === undefined ? {} : { trailer }),
      groups: tx.groups,
      documents: tx.documents,
    });
  }

  /**
   * The next segment, or undefined at the end of the input or after a fatal problem. Bad segments
   * are reported and skipped in a loop.
   */
  #next(): Segment | undefined {
    const input = this.#input;
    for (;;) {
      const start = this.#pos;
      if (start >= input.length) return undefined;
      let stop = findTerminator(input, start);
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
      const end = this.#pos;
      // Q-825: one CR, LF or CRLF directly after a terminator is skipped.
      if (!missing && input[this.#pos] === CR) this.#pos++;
      if (!missing && input[this.#pos] === LF) this.#pos++;
      const body = input.subarray(start, stop);
      if (missing) {
        if (body.every((b) => WHITE_SPACE.has(b))) {
          this.#segments--;
          return undefined;
        }
        this.#syntax(`Segment ${number} has no segment terminator`, start, number);
      }
      if (this.#scan) {
        let tagEnd = 0;
        while (tagEnd < body.length && tagEnd < 4 && body[tagEnd] !== EQUALS) tagEnd++;
        const tag = String.fromCharCode(...body.subarray(0, tagEnd));
        if (!TRADACOMS_ENVELOPE_TAGS.has(tag)) {
          if (TAG.test(tag)) return { tag, elements: [], number, offset: start, end };
          this.#syntax(`Segment ${number} does not start with a valid segment tag`, start, number);
          continue;
        }
      }
      let text: string;
      try {
        const ascii = this.#ascii || (this.#scan && body.every((b) => b < 0x80));
        text = ascii ? asciiDecoder.decode(body) : decode(body, this.#charset);
      } catch {
        this.#syntax(`Segment ${number} is not valid ${this.#charset.id}`, start, number);
        continue;
      }
      const split = splitSegment(text);
      if (!TAG.test(split.tag)) {
        this.#syntax(`Segment ${number} does not start with a valid segment tag`, start, number);
        continue;
      }
      return { ...split, number, offset: start, end };
    }
  }

  /** The record token when the segment belongs in the tree. */
  #emit(segment: Segment): RecordToken | undefined {
    const { tag } = segment;
    if (TRADACOMS_ENVELOPE_TAGS.has(tag) && !this.#inTree.has(tag)) return undefined;
    if (!this.#nodes.take(tag)) {
      this.log.keep({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        message: `Segment ${segment.number}, byte ${segment.offset} makes the tree hold more than ${this.#nodes.max} nodes; the rest is not read`,
        segment: segment.number,
        offset: segment.offset,
      });
      this.#stopped = true;
      return undefined;
    }
    const defs = this.#defs.get(tag);
    const fields: Record<string, FieldValue> = {};
    segment.elements.forEach((components, i) => {
      const value = elementValue(components, defs?.[i]);
      if (value !== undefined) setOwn(fields, fieldIdAt(defs, tag, i + 1), value);
    });
    return { id: tag, fields, segment: segment.number, offset: segment.offset };
  }

  /** Envelope headers and trailers keyed by position (`STX02`), whatever the grammar's names. */
  #token(segment: Segment): RecordToken {
    const fields: Record<string, FieldValue> = {};
    segment.elements.forEach((components, i) => {
      const value = elementValue(components, undefined);
      if (value !== undefined) setOwn(fields, positionalId(segment.tag, i + 1), value);
    });
    return { id: segment.tag, fields, segment: segment.number, offset: segment.offset };
  }

  #catalogue(
    kind: Extract<IssueKind, 'envelope.countMismatch' | 'envelope.sequenceMismatch'>,
    segment: Segment,
    params: { counted?: string },
  ): void {
    const nodePath = `${segment.tag}[${this.#seen.get(segment.tag) ?? 1}]`;
    this.log.push(
      createIssue(
        kind,
        { recordId: segment.tag, counted: params.counted ?? '' },
        { nodePath, segment: segment.number, offset: segment.offset },
        { grammar: this.#grammar },
      ),
    );
  }

  #invalid(message: string, segment: Segment): void {
    this.log.push({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      message,
      recordId: segment.tag,
      segment: segment.number,
      offset: segment.offset,
    });
  }

  #missing(message: string, recordId: string, at: { number: number; offset: number }): void {
    this.log.push({
      code: 'ENVELOPE_INVALID',
      severity: 'error',
      message,
      recordId,
      segment: at.number,
      offset: at.offset,
    });
  }

  #syntax(message: string, offset: number, segment: number, stops = false): void {
    const issue: Issue = { code: 'PARSE_SYNTAX', severity: 'error', message, segment, offset };
    if (stops) this.log.keep(issue);
    else this.log.push(issue);
  }
}
