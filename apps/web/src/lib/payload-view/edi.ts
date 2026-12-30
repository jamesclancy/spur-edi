// Segment formatters for EDIFACT, X12 and TRADACOMS (WP-842). Formatting is whitespace only:
// a line break and indentation go between segments, never inside one, and line breaks that
// already sit between segments are replaced. Each function returns a result and never throws.

import { indent, Output, TOO_LARGE, work } from './limits';

export type FormatResult = { ok: true; text: string } | { ok: false; reason: string };

interface Segment {
  /** The segment as received, terminator included (none for an unterminated tail). */
  readonly raw: string;
  /** The tag: the text before the first separator. */
  readonly tag: string;
}

interface Syntax {
  readonly terminator: string;
  /** Characters that end the tag. */
  readonly tagEnds: readonly string[];
  readonly release?: string;
}

const isLineBreak = (ch: string) => ch === '\n' || ch === '\r';

function tagOf(raw: string, syntax: Syntax): string {
  let end = raw.length;
  for (const ch of syntax.tagEnds) {
    const at = raw.indexOf(ch);
    if (at !== -1 && at < end) end = at;
  }
  return raw.slice(0, end).trim();
}

/**
 * Splits `text` from `start` into segments. Line breaks between segments are dropped unless the
 * terminator is itself a line break; a release character keeps the next character literal.
 */
function splitSegments(text: string, start: number, syntax: Syntax): Segment[] {
  const segments: Segment[] = [];
  const { terminator, release } = syntax;
  const lineTerminated = isLineBreak(terminator);
  let current = '';
  for (let i = start; i < text.length; i++) {
    work.steps++;
    const ch = text.charAt(i);
    if (current === '' && isLineBreak(ch) && ch !== terminator) continue;
    if (release !== undefined && ch === release && i + 1 < text.length) {
      current += ch + text.charAt(i + 1);
      i++;
      continue;
    }
    if (ch === terminator) {
      // A CR before an LF terminator is line-ending noise, not segment data.
      const body = lineTerminated && current.endsWith('\r') ? current.slice(0, -1) : current;
      if (body !== '' || !lineTerminated) {
        segments.push({ raw: body + ch, tag: tagOf(body, syntax) });
      }
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim() !== '') segments.push({ raw: current, tag: tagOf(current, syntax) });
  return segments;
}

/**
 * One segment per line, each kept with its own terminator. An LF terminator is the line break
 * itself; after any other terminator, CR included, an LF is inserted, so a CR stays a CR.
 */
function render(lines: { depth: number; raw: string }[], inputLength: number): FormatResult {
  const out = new Output(inputLength);
  let previous = '';
  for (const { depth, raw } of lines) {
    work.steps++;
    const gap = previous === '' || previous.endsWith('\n') ? '' : '\n';
    if (!out.push(gap + indent(depth) + raw)) return { ok: false, reason: TOO_LARGE };
    previous = raw;
  }
  return { ok: true, text: out.text() };
}

/** EDIFACT: delimiters from UNA if present, else the defaults of ISO 9735. */
export function formatEdifact(input: string): FormatResult {
  const text = input.trimStart();
  let component = ':';
  let element = '+';
  let release: string | undefined = '?';
  let terminator = "'";
  let start = 0;
  const lines: { depth: number; raw: string }[] = [];
  if (text.startsWith('UNA')) {
    if (text.length < 9)
      return { ok: false, reason: 'The UNA service string advice is incomplete' };
    component = text.charAt(3);
    element = text.charAt(4);
    const releaseChar = text.charAt(6);
    // A space in the release position means the interchange uses no release character.
    release = releaseChar === ' ' ? undefined : releaseChar;
    terminator = text.charAt(8);
    lines.push({ depth: 0, raw: text.slice(0, 9) });
    start = 9;
  }
  if (!text.includes(terminator, start)) {
    return { ok: false, reason: 'No EDIFACT segment terminator was found' };
  }
  const syntax: Syntax = {
    terminator,
    tagEnds: [element, component],
    ...(release === undefined ? {} : { release }),
  };
  let inGroup = false;
  let messageDepth = 1;
  let inMessage = false;
  for (const { raw, tag } of splitSegments(text, start, syntax)) {
    let depth: number;
    if (tag === 'UNB' || tag === 'UNZ') {
      depth = 0;
    } else if (tag === 'UNG') {
      inGroup = true;
      depth = 1;
    } else if (tag === 'UNE') {
      inGroup = false;
      depth = 1;
    } else if (tag === 'UNH') {
      inMessage = true;
      messageDepth = inGroup ? 2 : 1;
      depth = messageDepth;
    } else if (tag === 'UNT') {
      inMessage = false;
      depth = messageDepth;
    } else {
      depth = inMessage ? messageDepth + 1 : inGroup ? 2 : 1;
    }
    lines.push({ depth, raw });
  }
  return render(lines, text.length);
}

/** The fixed ISA segment is 106 characters: 16 element separators, then the terminator. */
const ISA_LENGTH = 106;

/** X12: separators from the fixed ISA positions. X12 has no release character. */
export function formatX12(input: string): FormatResult {
  const text = input.trimStart();
  if (!text.startsWith('ISA')) return { ok: false, reason: 'An X12 interchange starts with ISA' };
  if (text.length < ISA_LENGTH) return { ok: false, reason: 'The ISA segment is incomplete' };
  const element = text.charAt(3);
  const component = text.charAt(104);
  const terminator = text.charAt(105);
  const isa = text.slice(0, ISA_LENGTH - 1);
  if (isa.split(element).length !== 17 || text.charAt(103) !== element) {
    return { ok: false, reason: 'The ISA segment is not 106 characters long' };
  }
  const syntax: Syntax = { terminator, tagEnds: [element, component] };
  const lines = splitSegments(text, 0, syntax).map(({ raw, tag }) => {
    const depth =
      tag === 'ISA' || tag === 'IEA'
        ? 0
        : tag === 'GS' || tag === 'GE'
          ? 1
          : tag === 'ST' || tag === 'SE'
            ? 2
            : 3;
    return { depth, raw };
  });
  return render(lines, text.length);
}

/** TRADACOMS: `'` terminates, `?` releases, `=` ends the tag. */
export function formatTradacoms(input: string): FormatResult {
  const text = input.trimStart();
  if (!text.includes("'"))
    return { ok: false, reason: 'No TRADACOMS segment terminator was found' };
  const syntax: Syntax = { terminator: "'", tagEnds: ['=', '+', ':'], release: '?' };
  let inMessage = false;
  const lines = splitSegments(text, 0, syntax).map(({ raw, tag }) => {
    let depth: number;
    if (tag === 'STX' || tag === 'END') depth = 0;
    else if (tag === 'MHD') {
      inMessage = true;
      depth = 1;
    } else if (tag === 'MTR') {
      inMessage = false;
      depth = 1;
    } else depth = inMessage ? 2 : 1;
    return { depth, raw };
  });
  return render(lines, text.length);
}
