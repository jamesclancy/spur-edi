// TRADACOMS syntax (section 9 "TRADACOMS", Q-741, Q-825): five fixed special characters that no
// header changes, a segment tag separated from its elements by `=`, and `?` releasing any of the
// five, itself included.

/** The fixed separators; a grammar's `syntax.separators` names the same characters. */
export const TRADACOMS_SEPARATORS = {
  segment: "'",
  element: '+',
  component: ':',
  release: '?',
  tag: '=',
} as const;

/** The characters the writer releases, the release character itself included. */
const SPECIAL = new Set(["'", '+', ':', '?', '=']);

/** Envelope segments: transmission, batch and message bounds; everything else is message content. */
export const TRADACOMS_ENVELOPE_TAGS: ReadonlySet<string> = new Set([
  'STX',
  'BAT',
  'MHD',
  'MTR',
  'EOB',
  'END',
]);

/** A segment tag: three upper-case letters or digits. */
export const TAG = /^[A-Z0-9]{3}$/;

export const QUOTE = 0x27;
export const RELEASE = 0x3f;
const PLUS = 0x2b;
const COLON = 0x3a;

/** One segment body split: its tag, then each element as its components, releases removed. */
export interface SplitSegment {
  readonly tag: string;
  readonly elements: readonly (readonly string[])[];
}

/**
 * Splits a decoded segment body (terminator excluded) at the unreleased separators. A body without
 * a tag separator is a tag with no elements. A release character drops out and keeps the next
 * character as data; one at the very end keeps nothing. Values are slices of the body, joined
 * only where a release occurs, so no value is built one character at a time (REQ-GRM-005).
 */
export function splitSegment(body: string): SplitSegment {
  const eq = body.indexOf('=');
  if (eq === -1) return { tag: body, elements: [] };
  const elements: string[][] = [];
  let components: string[] = [];
  let start = eq + 1;
  /** Pieces of the current value before its latest release, when it has one. */
  let pieces: string[] | undefined;
  const value = (end: number): string => {
    if (pieces === undefined) return body.slice(start, end);
    pieces.push(body.slice(start, end));
    const joined = pieces.join('');
    pieces = undefined;
    return joined;
  };
  for (let i = start; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === RELEASE) {
      pieces ??= [];
      pieces.push(body.slice(start, i));
      start = i + 1;
      i++;
    } else if (ch === PLUS) {
      components.push(value(i));
      elements.push(components);
      components = [];
      start = i + 1;
    } else if (ch === COLON) {
      components.push(value(i));
      start = i + 1;
    }
  }
  components.push(value(body.length));
  elements.push(components);
  return { tag: body.slice(0, eq), elements };
}

/** Releases every special character in `value` (REQ-GRM-010). */
export function escapeValue(value: string): string {
  let out = '';
  for (const ch of value) out += SPECIAL.has(ch) ? `?${ch}` : ch;
  return out;
}

/**
 * The end of the segment starting at `start`: the index of its unreleased terminator, or -1 when
 * the input ends first. A terminator is released when an odd run of `?` comes right before it.
 */
export function findTerminator(input: Uint8Array, start: number): number {
  let from = start;
  for (;;) {
    const stop = input.indexOf(QUOTE, from);
    if (stop === -1) return -1;
    let releases = 0;
    while (stop - releases - 1 >= start && input[stop - releases - 1] === RELEASE) releases++;
    if (releases % 2 === 0) return stop;
    from = stop + 1;
  }
}
