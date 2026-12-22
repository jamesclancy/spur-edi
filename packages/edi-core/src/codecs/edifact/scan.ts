// The EDIFACT envelope scan (WP-113, REQ-ENG-008): finds every interchange, functional group and
// message with its byte range straight from the bytes, without decoding the input or building
// trees or field values, so the engine can split a large file into chunk jobs by byte range.
// Only the envelope segments (UNB, UNZ, UNG, UNE, UNH, UNT) are decoded, one at a time; every
// other segment is found by its terminator and read for its tag alone. The boundaries come from
// the same envelope pass as `tokenizeEdifact` (EnvelopeChecker), so on well-formed input they are
// the ones a full parse finds.
import iconv from 'iconv-lite';
import { type Charset, UTF8 } from '../../charset/table.ts';
import type { CodecGrammar } from '../../codec.ts';
import { IssueLog } from '../issue-log.ts';
import { type EdifactInterchangeInfo, EnvelopeChecker, envelopeBudget } from './envelope.ts';
// A cycle with index.ts, which registers the scan on the codec; both only call each other's
// function declarations, which ES modules bind before either module body runs.
import { tokenizeEdifact } from './index.ts';
import { sniffSyntaxId, syntaxCharset } from './input.ts';
import { type RawSegment, segmentElements } from './scanner.ts';
import {
  defaultSeparators,
  EDIFACT_DEFAULT_SEPARATORS,
  EDIFACT_LIMITS,
  type EdifactSeparators,
  parseUna,
  sameSeparators,
} from './syntax.ts';

/** The grammar a scan falls back to `tokenizeEdifact` with: no structure, so no record cap bites. */
const SCAN_GRAMMAR: CodecGrammar = {
  checksum: '',
  grammar: {
    grammar: 1,
    editype: 'edifact',
    messageType: 'ENVELOPE_SCAN',
    version: 1,
    structure: [],
    records: {},
  },
};

/** Leading bytes inspected to find UNA, UNB and the syntax identifier, as `decodeInput` does. */
const PREFIX = 64;
const CR = 13;
const LF = 10;
/** Service segments whose element values the envelope pass reads. */
const VALUES: ReadonlySet<string> = new Set(['UNB', 'UNZ', 'UNG', 'UNE', 'UNH', 'UNT']);

/** Thrown inside the byte scan when the input needs the decoding path (UCS-4, a non-ASCII UNA). */
class NeedsDecoding extends Error {}

const isTagByte = (b: number | undefined): boolean =>
  b !== undefined && ((b >= 0x41 && b <= 0x5a) || (b >= 0x30 && b <= 0x39));

const latin1 = (bytes: Uint8Array): string => iconv.decode(bytes, 'latin1');

/**
 * The interchanges of an EDIFACT input with their groups and messages as byte ranges, plus the
 * UNB, UNZ, UNG and UNE header and trailer values, without building trees (REQ-ENG-008). A bare
 * message (input that does not start with UNA or UNB) has no interchange and gives an empty list.
 *
 * It is a cheap pass, not a check: it reports no issues, and on malformed input its boundaries may
 * differ from `tokenizeEdifact`'s where the tokenizer drops a segment it rejects (too many data
 * elements, bytes the charset does not define). It keeps no more envelope entries than the
 * tokenizer's budget allows, and has no record cap. The lists are envelope lists over `input`, as
 * `tokenizeEdifact` returns: `input` must stay unchanged while they are read, and
 * `snapshotEdifactEnvelope` copies them.
 */
export function scanEdifactEnvelope(input: Uint8Array): readonly EdifactInterchangeInfo[] {
  try {
    return byteScan(input);
  } catch (error) {
    if (!(error instanceof NeedsDecoding)) throw error;
    // UCS-4 input, or separators outside ASCII: the envelope pass of the tokenizer over the
    // decoded text. Its records are never read, so no record token or tree is built.
    return tokenizeEdifact(input, SCAN_GRAMMAR).interchanges ?? [];
  }
}

function byteScan(input: Uint8Array): readonly EdifactInterchangeInfo[] {
  if (input.length >= 4 && input[0] === 0 && input[1] === 0 && input[2] === 0) {
    throw new NeedsDecoding();
  }
  const base = input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf ? 3 : 0;
  const sniff = sniffSyntaxId(latin1(input.subarray(base, base + PREFIX)));
  if (!sniff.interchange) return [];
  const known = syntaxCharset(sniff.id);
  const charset = known ?? UTF8;
  const checker = new EnvelopeChecker(
    {},
    new IssueLog(),
    input,
    charset,
    known?.id,
    envelopeBudget(input.length),
  );
  for (const seg of byteSegments(input, base, charset)) checker.push(seg);
  checker.finish();
  return checker.interchanges;
}

/**
 * Yields the segments of `input` from byte `pos` as `scanSegments` does with `tagsOnly`, found by
 * byte search: the separators are ASCII and every supported charset but UCS-4 is ASCII
 * compatible, so a separator byte is always the separator. Only envelope segments carry elements.
 */
function* byteSegments(input: Uint8Array, pos: number, charset: Charset): Generator<RawSegment> {
  let seps = EDIFACT_DEFAULT_SEPARATORS;
  let una = false;
  let number = 0;
  const length = input.length;
  while (pos < length) {
    const c = input[pos] as number;
    const terminator = seps.segment.charCodeAt(0);
    if ((c === CR || c === LF) && c !== terminator) {
      pos++;
      continue;
    }
    if (c === 0x55 && input[pos + 1] === 0x4e && input[pos + 2] === 0x41) {
      const six = input.subarray(pos + 3, pos + 9);
      if (six.some((b) => b >= 0x80)) throw new NeedsDecoding();
      const offset = pos;
      seps = parseUna(latin1(six)) ?? EDIFACT_DEFAULT_SEPARATORS;
      una = true;
      pos = Math.min(length, pos + 9);
      yield { tag: 'UNA', elements: [], number: 0, offset, end: pos, separators: seps };
      continue;
    }
    number++;
    const offset = pos;
    const found = segmentEnd(input, pos, seps);
    pos = found.next;
    if (found.broken || pos - offset > EDIFACT_LIMITS.maxSegmentBytes) continue;
    const tag = tagAt(input, offset, found.next, seps);
    if (tag === undefined) continue;
    if (!VALUES.has(tag)) {
      yield { tag, elements: [], number, offset, end: pos, separators: seps };
      continue;
    }
    const text = iconv.decode(input.subarray(offset, pos), charset.encoding, { stripBOM: false });
    const elements = segmentElements(text, seps).slice(1);
    if (tag === 'UNB') {
      const readWith = seps;
      if (!una) {
        const repetition = defaultSeparators(elements[0]?.[0]?.[1]).repetition;
        if (repetition !== undefined) seps = { ...seps, repetition };
      }
      yield {
        tag,
        elements,
        number,
        offset,
        end: pos,
        separators: seps,
        una,
        ...(sameSeparators(readWith, seps) ? {} : { readWith }),
      };
      continue;
    }
    yield { tag, elements, number, offset, end: pos, separators: seps };
    if (tag === 'UNZ') {
      seps = EDIFACT_DEFAULT_SEPARATORS;
      una = false;
    }
  }
}

/**
 * Where the segment starting at `pos` ends: just past its terminator, or the end of the input. A
 * terminator preceded by an odd run of release characters is released and does not end it.
 * `broken` when the input ends with a release character, which the tokenizer rejects.
 */
function segmentEnd(
  input: Uint8Array,
  pos: number,
  seps: EdifactSeparators,
): { next: number; broken: boolean } {
  const terminator = seps.segment.charCodeAt(0);
  const release = seps.release === undefined ? -1 : seps.release.charCodeAt(0);
  let from = pos;
  for (;;) {
    const at = input.indexOf(terminator, from);
    const stop = at === -1 ? input.length : at;
    let run = 0;
    while (release !== -1 && stop - run - 1 >= pos && input[stop - run - 1] === release) run++;
    if (at === -1) return { next: input.length, broken: run % 2 === 1 };
    if (run % 2 === 0) return { next: at + 1, broken: false };
    from = at + 1;
  }
}

/**
 * The tag of the segment in `[start, end)`: three letters or digits followed by the element
 * separator, the terminator or the end of the input; undefined otherwise, as the tokenizer
 * rejects such a segment.
 */
function tagAt(
  input: Uint8Array,
  start: number,
  end: number,
  seps: EdifactSeparators,
): string | undefined {
  if (!isTagByte(input[start]) || !isTagByte(input[start + 1]) || !isTagByte(input[start + 2])) {
    return undefined;
  }
  const after = start + 3;
  if (after < end) {
    const b = input[after];
    if (b !== seps.element.charCodeAt(0) && b !== seps.segment.charCodeAt(0)) return undefined;
  } else if (after > end) {
    return undefined;
  }
  return String.fromCharCode(
    input[start] as number,
    input[start + 1] as number,
    input[start + 2] as number,
  );
}
