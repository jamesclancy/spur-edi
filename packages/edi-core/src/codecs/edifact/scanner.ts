// Splits decoded EDIFACT text into segments, elements, repetitions and components, honouring the
// release character for every service character and itself (REQ-GRM-007). It is a generator, so
// callers stream (REQ-GRM-005). A UNA changes the separators from that point on; a UNZ restores
// the defaults for the next interchange; a UNB without a UNA before it applies the defaults of
// its syntax version.
import type { DecodedInput } from './input.ts';
import type { IssueLog } from './issue-log.ts';
import {
  defaultSeparators,
  EDIFACT_DEFAULT_SEPARATORS,
  EDIFACT_LIMITS,
  type EdifactSeparators,
  parseUna,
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
}

const TAG = /^[A-Z0-9]{3}$/;
const CR = 13;
const LF = 10;

const code = (char: string | undefined): number => (char === undefined ? -1 : char.charCodeAt(0));

/**
 * Yields the segments of `input`. Problems are `PARSE_SYNTAX` issues pushed to `log` (leave it out
 * on a second pass); a segment with a problem is not yielded.
 */
export function* scanSegments(
  input: DecodedInput,
  initial: EdifactSeparators,
  log?: IssueLog,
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
    const scanned = scanOne(text, pos, seps);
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
      if (!una) seps = { ...seps, ...repetitionOf(defaultSeparators(version)) };
      yield { tag, elements, number, offset, end, separators: seps, una };
      continue;
    }
    yield { tag, elements, number, offset, end, separators: seps };
    if (tag === 'UNZ') {
      seps = EDIFACT_DEFAULT_SEPARATORS;
      una = false;
    }
  }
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

const unescapers = new Map<string, RegExp>();

/** Matches a release character and the character it releases, for one-pass unescaping. */
function unescaper(release: string): RegExp {
  let re = unescapers.get(release);
  if (re === undefined) {
    re = new RegExp(`${release.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}([\\s\\S])`, 'g');
    unescapers.set(release, re);
  }
  return re;
}

/**
 * Scans one segment from `pos`. Past a limit, the segment size included and checked on every
 * character, released ones too, it stops building values but still finds the end. A value is one
 * slice of the input, unescaped in one pass when it holds a release character, so building it
 * costs no more than its length (REQ-GRM-005).
 */
function scanOne(text: string, pos: number, seps: EdifactSeparators): Scanned {
  const comp = code(seps.component);
  const elem = code(seps.element);
  const seg = code(seps.segment);
  const rel = code(seps.release);
  const rep = code(seps.repetition);
  const out: Scanned = { elements: [], next: text.length, terminated: false };
  let reps: string[][] = [];
  let comps: string[] = [];
  let chunk = pos;
  let released = false;
  let building = true;
  const fail = (problem: string): void => {
    out.problem ??= problem;
    building = false;
  };
  const endComponent = (i: number): void => {
    if (!building) return;
    const raw = text.slice(chunk, i);
    comps.push(released ? raw.replace(unescaper(seps.release as string), '$1') : raw);
    released = false;
    if (comps.length > EDIFACT_LIMITS.maxComponents) fail('has too many components');
  };
  const endRepetition = (): void => {
    if (!building) return;
    reps.push(comps);
    comps = [];
    if (reps.length > EDIFACT_LIMITS.maxRepetitions) fail('has too many repetitions');
  };
  const endElement = (): void => {
    if (!building) return;
    out.elements.push(reps);
    reps = [];
    // The tag is element 0.
    if (out.elements.length > EDIFACT_LIMITS.maxElements + 1) fail('has too many data elements');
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
