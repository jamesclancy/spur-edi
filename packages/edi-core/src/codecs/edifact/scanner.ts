// Splits decoded EDIFACT text into segments, elements, repetitions and components, honouring the
// release character for every service character and itself (REQ-GRM-007). It is a generator, so
// callers stream (REQ-GRM-005). A UNA changes the separators from that point on; a UNZ restores
// the defaults for the next interchange; a UNB without a UNA before it applies the defaults of
// its syntax version.

import type { IssueLog } from '../issue-log.ts';
import type { DecodedInput } from './input.ts';
import {
  defaultSeparators,
  EDIFACT_DEFAULT_SEPARATORS,
  EDIFACT_LIMITS,
  type EdifactSeparators,
  parseUna,
  sameSeparators,
} from './syntax.ts';

/** One element: its repetitions, each a list of components. */
export type RawElement = string[][];

export interface RawSegment {
  /** Segment tag, or `UNA` for the service string advice. */
  readonly tag: string;
  /** Data elements after the tag; empty for UNA. */
  readonly elements: readonly RawElement[];
  /** 1-based segment number in the input; UNA is not a segment and has 0. */
  readonly number: number;
  /** Byte offset of the first character. */
  readonly offset: number;
  /** Byte offset after the segment terminator. */
  readonly end: number;
  /** Separators in effect after this segment. */
  readonly separators: EdifactSeparators;
  /** True when a UNA preceded this UNB in its interchange. */
  readonly una?: boolean;
  /** The separators this UNB was read with, when they differ from `separators`. */
  readonly readWith?: EdifactSeparators;
}

const TAG = /^[A-Z0-9]{3}$/;
const CR = 13;
const LF = 10;

const code = (char: string | undefined): number => (char === undefined ? -1 : char.charCodeAt(0));

/** Service segments whose values the envelope pass reads; it needs only the tag of the rest. */
const ENVELOPE_VALUES: ReadonlySet<string> = new Set(['UNB', 'UNZ', 'UNG', 'UNE', 'UNH', 'UNT']);

/**
 * Yields the segments of `input`. Problems are `PARSE_SYNTAX` issues pushed to `log` (leave it out
 * on a second pass); a segment with a problem is not yielded. With `tagsOnly`, a segment that is
 * not an envelope segment (UNB, UNZ, UNG, UNE, UNH, UNT) is checked against every limit but
 * yielded with its tag alone, so the envelope pass builds no message values.
 */
export function* scanSegments(
  input: DecodedInput,
  initial: EdifactSeparators,
  log?: IssueLog,
  tagsOnly = false,
): Generator<RawSegment> {
  const { text } = input;
  const offsetAt = input.counter();
  let seps = initial;
  let una = false;
  let number = 0;
  let pos = 0;
  const syntax = (message: string, segment: number, offset: number): void => {
    log?.push({ code: 'PARSE_SYNTAX', severity: 'error', message, segment, offset });
  };
  while (pos < text.length) {
    const c = text.charCodeAt(pos);
    if ((c === CR || c === LF) && c !== code(seps.segment)) {
      pos++;
      continue;
    }
    if (text.startsWith('UNA', pos)) {
      const offset = offsetAt(pos);
      const parsed = parseUna(text.slice(pos + 3, pos + 9));
      if (parsed === undefined) {
        syntax('The UNA service string advice is invalid; the default separators apply', 0, offset);
      }
      seps = parsed ?? EDIFACT_DEFAULT_SEPARATORS;
      una = true;
      pos = Math.min(text.length, pos + 9);
      yield { tag: 'UNA', elements: [], number: 0, offset, end: offsetAt(pos), separators: seps };
      continue;
    }
    // SPEC-Q-174: segments count from 1 across the input; the UNA is not counted.
    number++;
    const start = pos;
    const offset = offsetAt(start);
    const scanned = scanOne(text, pos, seps, tagsOnly);
    pos = scanned.next;
    const end = offsetAt(pos);
    if (scanned.problem === undefined && end - offset > EDIFACT_LIMITS.maxSegmentBytes) {
      scanned.problem = `is longer than ${EDIFACT_LIMITS.maxSegmentBytes} bytes`;
    }
    const [head, ...elements] = scanned.elements;
    const tag = head?.length === 1 && head[0]?.length === 1 ? (head[0][0] as string) : '';
    if (scanned.problem === undefined && !TAG.test(tag)) {
      scanned.problem = 'has no valid segment tag';
    }
    if (scanned.problem !== undefined) {
      syntax(`Segment ${number} ${scanned.problem}`, number, offset);
      continue;
    }
    // An unterminated last segment is reported but kept, so no data is lost.
    if (!scanned.terminated) syntax(`Segment ${number} is not terminated`, number, offset);
    // SPEC-Q-172: without a UNA, the repetition separator follows the UNB syntax version.
    if (tag === 'UNB') {
      const version = elements[0]?.[0]?.[1];
      const readWith = seps;
      if (!una) seps = { ...seps, ...repetitionOf(defaultSeparators(version)) };
      yield {
        tag,
        elements,
        number,
        offset,
        end,
        separators: seps,
        una,
        ...(sameSeparators(readWith, seps) ? {} : { readWith }),
      };
      continue;
    }
    yield { tag, elements, number, offset, end, separators: seps };
    if (tag === 'UNZ') {
      seps = EDIFACT_DEFAULT_SEPARATORS;
      una = false;
    }
  }
}

/**
 * The elements of the one segment `text` holds, read with `seps`, the tag as element 0. The
 * envelope store reads its UNB, UNZ, UNG, UNE and UNH again with it when a caller asks for them.
 */
export function segmentElements(text: string, seps: EdifactSeparators): RawElement[] {
  return scanOne(text, 0, seps, false).elements;
}

function repetitionOf(seps: EdifactSeparators): Pick<EdifactSeparators, 'repetition'> {
  return seps.repetition === undefined ? {} : { repetition: seps.repetition };
}

interface Scanned {
  elements: RawElement[];
  next: number;
  terminated: boolean;
  problem?: string;
}

/** Parts joined at a time while unescaping, so the part list stays small. */
const UNESCAPE_BATCH = 1024;

/**
 * `raw` without its release characters, each released character kept. One `indexOf` scan; the
 * pieces are joined in batches, so even a value made only of release pairs costs about twice its
 * length at peak and never one object per character (REQ-GRM-005).
 */
function unescapeValue(raw: string, release: string): string {
  const batches: string[] = [];
  let parts: string[] = [];
  let from = 0;
  for (let at = raw.indexOf(release); at !== -1; at = raw.indexOf(release, at + 2)) {
    parts.push(raw.slice(from, at));
    // The released character starts the next piece.
    from = at + 1;
    if (parts.length === UNESCAPE_BATCH) {
      batches.push(parts.join(''));
      parts = [];
    }
  }
  parts.push(raw.slice(from));
  batches.push(parts.join(''));
  return batches.length === 1 ? (batches[0] as string) : batches.join('');
}

/**
 * Scans one segment from `pos`. Past a limit, the segment size included and checked on every
 * character, released ones too, it stops building values but still finds the end. A value is one
 * slice of the input, unescaped once when it holds a release character. With `tagsOnly`, values
 * after the tag of a non-envelope segment are only counted against the limits.
 */
function scanOne(text: string, pos: number, seps: EdifactSeparators, tagsOnly: boolean): Scanned {
  const comp = code(seps.component);
  const elem = code(seps.element);
  const seg = code(seps.segment);
  const rel = code(seps.release);
  const rep = code(seps.repetition);
  const out: Scanned = { elements: [], next: text.length, terminated: false };
  let reps: string[][] = [];
  let comps: string[] = [];
  let components = 0;
  let repetitions = 0;
  let elements = 0;
  let chunk = pos;
  let released = false;
  let building = true;
  let values = true;
  const fail = (problem: string): void => {
    out.problem ??= problem;
    building = false;
  };
  const endComponent = (i: number): void => {
    if (!building) return;
    if (values) {
      const raw = text.slice(chunk, i);
      comps.push(released ? unescapeValue(raw, seps.release as string) : raw);
    }
    released = false;
    if (++components > EDIFACT_LIMITS.maxComponents) fail('has too many components');
  };
  const endRepetition = (): void => {
    if (!building) return;
    if (values) {
      reps.push(comps);
      comps = [];
    }
    components = 0;
    if (++repetitions > EDIFACT_LIMITS.maxRepetitions) fail('has too many repetitions');
  };
  const endElement = (): void => {
    if (!building) return;
    if (values) {
      out.elements.push(reps);
      reps = [];
    }
    repetitions = 0;
    // The tag is element 0.
    if (++elements > EDIFACT_LIMITS.maxElements + 1) fail('has too many data elements');
    if (elements === 1 && tagsOnly && !ENVELOPE_VALUES.has(out.elements[0]?.[0]?.[0] ?? '')) {
      values = false;
    }
  };
  let i = pos;
  for (; i < text.length; i++) {
    if (building && i - pos > EDIFACT_LIMITS.maxSegmentBytes) building = false;
    const c = text.charCodeAt(i);
    if (c === rel) {
      if (i + 1 >= text.length) {
        fail('ends with a release character');
        break;
      }
      released = true;
      i++;
      continue;
    }
    if (c === seg) {
      endComponent(i);
      endRepetition();
      endElement();
      out.terminated = true;
      out.next = i + 1;
      return out;
    }
    if (c === elem) {
      endComponent(i);
      endRepetition();
      endElement();
      chunk = i + 1;
    } else if (c === comp) {
      endComponent(i);
      chunk = i + 1;
    } else if (c === rep) {
      endComponent(i);
      endRepetition();
      chunk = i + 1;
    }
  }
  endComponent(i);
  endRepetition();
  endElement();
  return out;
}
