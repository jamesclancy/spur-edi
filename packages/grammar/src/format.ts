// The date and time `format` language (Q-034, Q-223), shared by the grammar loader, the X12
// template importer and the WP-110 format check in edi-core so that the checks stay in step.
// Tokens: CCYY, YY, MM, DD, HH, mm (minutes), SS (seconds), dd (hundredths); any other letter is
// an error and every other character is a literal. Brackets mark an optional part, present whole
// or left out, which may nest. Formats come from untrusted grammars and templates, so parsing is
// iterative and linear in the format's length, and the loader enforces the limits below.

/** Longest format the loader accepts, in characters. */
export const FORMAT_MAX_LENGTH = 64;
/** Most optional parts (bracket pairs) one format may have. */
export const FORMAT_MAX_OPTIONAL_PARTS = 4;
/** Deepest nesting of optional parts: `HHmm[SS[dd]]` nests 2 deep. */
export const FORMAT_MAX_DEPTH = 2;

/** The message part naming the format language, shared with the X12 importer. */
export const FORMAT_LANGUAGE = 'CCYY, YY, MM, DD, HH, mm, SS, dd, [optional parts] and literals';

export type FormatToken = 'CCYY' | 'YY' | 'MM' | 'DD' | 'HH' | 'mm' | 'SS' | 'dd';

/** Width in digits of each token. */
export const FORMAT_TOKEN_WIDTH: Readonly<Record<FormatToken, number>> = {
  CCYY: 4,
  YY: 2,
  MM: 2,
  DD: 2,
  HH: 2,
  mm: 2,
  SS: 2,
  dd: 2,
};

/**
 * One step of a parsed format. `optional` starts an optional part: a matcher either goes on to
 * the next step or jumps to `skip`, the index just after the part.
 */
export type FormatStep =
  | { readonly op: 'token'; readonly token: FormatToken }
  | { readonly op: 'literal'; readonly text: string }
  | { readonly op: 'optional'; readonly skip: number };

export interface ParsedFormat {
  readonly steps: readonly FormatStep[];
  readonly optionalParts: number;
  readonly depth: number;
}

/** Why a format is not in the language: an unknown letter, a repeated token, a stray bracket. */
export type FormatSyntaxProblem = 'language' | 'emptyPart';

// CCYY before YY so the longest token wins; brackets and literal runs are their own parts.
const FORMAT_PART = /CCYY|YY|MM|DD|HH|mm|SS|dd|\[|\]|[^A-Za-z[\]]+|[A-Za-z]/g;
const TOKENS = new Set<string>(Object.keys(FORMAT_TOKEN_WIDTH));

/**
 * Parses `format` into steps, in one pass with an explicit stack. Fails on an unknown letter, a
 * token used twice, unbalanced brackets (`language`) or an optional part without a token
 * (`emptyPart`, which also covers `[]` and punctuation-only parts such as `[:]`).
 */
export function parseFormat(
  format: string,
): ParsedFormat | { readonly problem: FormatSyntaxProblem } {
  const steps: { op: string; token?: FormatToken; text?: string; skip?: number }[] = [];
  const used = new Set<string>();
  // Open optional parts: the index of their `optional` step and whether they hold a token yet.
  const open: { start: number; hasToken: boolean }[] = [];
  let optionalParts = 0;
  let depth = 0;
  for (const [part] of format.matchAll(FORMAT_PART)) {
    if (part === '[') {
      open.push({ start: steps.length, hasToken: false });
      steps.push({ op: 'optional', skip: -1 });
      optionalParts++;
      depth = Math.max(depth, open.length);
    } else if (part === ']') {
      const top = open.pop();
      if (top === undefined) return { problem: 'language' };
      if (!top.hasToken) return { problem: 'emptyPart' };
      (steps[top.start] as { skip: number }).skip = steps.length;
      const outer = open.at(-1);
      if (outer !== undefined) outer.hasToken = true;
    } else if (/^[A-Za-z]/.test(part)) {
      if (!TOKENS.has(part) || used.has(part)) return { problem: 'language' };
      used.add(part);
      steps.push({ op: 'token', token: part as FormatToken });
      const top = open.at(-1);
      if (top !== undefined) top.hasToken = true;
    } else {
      steps.push({ op: 'literal', text: part });
    }
  }
  if (open.length > 0) return { problem: 'language' };
  return { steps: steps as FormatStep[], optionalParts, depth };
}

/** What is wrong with a format for the loader: outside the language, or over a limit. */
export type FormatProblem =
  { readonly kind: 'language' } | { readonly kind: 'limit'; readonly text: string };

/** The loader's check: the format language plus the size limits; undefined when the format is fine. */
export function formatProblem(format: string): FormatProblem | undefined {
  if (format.length > FORMAT_MAX_LENGTH) {
    return { kind: 'limit', text: `is longer than ${FORMAT_MAX_LENGTH} characters` };
  }
  const parsed = parseFormat(format);
  if ('problem' in parsed) {
    return parsed.problem === 'language'
      ? { kind: 'language' }
      : { kind: 'limit', text: 'has an optional part without a token' };
  }
  if (parsed.optionalParts > FORMAT_MAX_OPTIONAL_PARTS) {
    return { kind: 'limit', text: `has more than ${FORMAT_MAX_OPTIONAL_PARTS} optional parts` };
  }
  if (parsed.depth > FORMAT_MAX_DEPTH) {
    return { kind: 'limit', text: `nests optional parts deeper than ${FORMAT_MAX_DEPTH}` };
  }
  return undefined;
}

/** True when the loader accepts `format`. */
export function isValidFormat(format: string): boolean {
  return formatProblem(format) === undefined;
}
