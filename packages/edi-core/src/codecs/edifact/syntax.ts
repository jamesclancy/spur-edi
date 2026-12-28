// UN/EDIFACT service characters (ISO 9735 as published by UNECE): the UNA service string advice,
// the syntax defaults, and the limits the tokenizer enforces on untrusted input.
import type { Separators } from '@spur/grammar';
import type { CodecGrammar } from '../../codec.ts';
import { MAX_FIELD_REPEAT } from '../../path/fields.ts';
import { MAX_TREE_NODES } from '../../tree/schema.ts';

export type EdifactDecimalMark = '.' | ',';

/** The service characters in effect for an interchange or a bare message. */
export interface EdifactSeparators {
  readonly component: string;
  readonly element: string;
  readonly decimal: EdifactDecimalMark;
  /** Absent when a UNA marks it unused (a space). */
  readonly release?: string;
  /** Absent before syntax version 4, unless a UNA names one. */
  readonly repetition?: string;
  readonly segment: string;
}

/** The ISO 9735 defaults when no UNA is present (syntax versions 1 to 3). */
export const EDIFACT_DEFAULT_SEPARATORS: EdifactSeparators = Object.freeze({
  component: ':',
  element: '+',
  decimal: '.',
  release: '?',
  segment: "'",
});

/** The repetition separator syntax version 4 defines by default. */
export const EDIFACT_V4_REPETITION = '*';

// SPEC-Q-172
/** The defaults for a syntax version: version 4 adds the repetition separator. */
export function defaultSeparators(syntaxVersion: string | undefined): EdifactSeparators {
  return syntaxVersion === '4'
    ? { ...EDIFACT_DEFAULT_SEPARATORS, repetition: EDIFACT_V4_REPETITION }
    : EDIFACT_DEFAULT_SEPARATORS;
}

const UNUSED = ' ';

/** A separator from a UNA position or a grammar, where a space or nothing means unused. */
export const used = (char: string | undefined): string | undefined =>
  char === undefined || char === UNUSED || char === '' ? undefined : char;

/**
 * Reads the six characters after `UNA`: component, element, decimal mark, release, repetition
 * (reserved before version 4) and segment terminator. Returns `undefined` when they are not
 * usable: a decimal mark other than `.` or `,`, or the same character in two roles.
 */
export function parseUna(six: string): EdifactSeparators | undefined {
  const [component, element, decimal, release, repetition, segment] = [...six];
  if (decimal !== '.' && decimal !== ',') return undefined;
  const seps = withOptional(
    {
      component: component as string,
      element: element as string,
      decimal,
      segment: segment as string,
    },
    used(release),
    used(repetition),
  );
  return distinct(seps) &&
    seps.component !== UNUSED &&
    seps.element !== UNUSED &&
    seps.segment !== UNUSED
    ? seps
    : undefined;
}

/** The six UNA characters for `seps`. */
export function formatUna(seps: EdifactSeparators): string {
  return `UNA${seps.component}${seps.element}${seps.decimal}${seps.release ?? UNUSED}${seps.repetition ?? UNUSED}${seps.segment}`;
}

/** Separators for a bare message: the grammar's, with the defaults filling the gaps. */
export function grammarSeparators(grammar: CodecGrammar): EdifactSeparators {
  const g: Separators = grammar.grammar.syntax?.separators ?? {};
  const d = EDIFACT_DEFAULT_SEPARATORS;
  return withOptional(
    {
      component: used(g.component) ?? d.component,
      element: used(g.element) ?? d.element,
      decimal: grammarMark(grammar),
      segment: used(g.segment) ?? d.segment,
    },
    g.release === undefined ? d.release : used(g.release),
    used(g.repetition),
  );
}

export function grammarMark(grammar: CodecGrammar): EdifactDecimalMark {
  return grammar.grammar.syntax?.decimalMark === ',' ? ',' : '.';
}

export function withOptional(
  base: Omit<EdifactSeparators, 'release' | 'repetition'>,
  release: string | undefined,
  repetition: string | undefined,
): EdifactSeparators {
  return {
    ...base,
    ...(release === undefined ? {} : { release }),
    ...(repetition === undefined ? {} : { repetition }),
  };
}

/** The structural service characters of `seps`, the ones a value must have released. */
export function serviceChars(seps: EdifactSeparators): string[] {
  const chars = [seps.component, seps.element, seps.segment];
  if (seps.release !== undefined) chars.push(seps.release);
  if (seps.repetition !== undefined) chars.push(seps.repetition);
  return chars;
}

function distinct(seps: EdifactSeparators): boolean {
  const chars = serviceChars(seps);
  return new Set(chars).size === chars.length;
}

export function sameSeparators(a: EdifactSeparators, b: EdifactSeparators): boolean {
  return (
    a.component === b.component &&
    a.element === b.element &&
    a.decimal === b.decimal &&
    a.release === b.release &&
    a.repetition === b.repetition &&
    a.segment === b.segment
  );
}

/**
 * Bounds on untrusted input. A segment, element count, component count or repetition count past
 * them is `PARSE_SYNTAX` and the segment is skipped, so a hostile file cannot make the tokenizer
 * build unbounded strings or arrays. `maxRecords` keeps every tree within `maxNodes`, which is
 * `MAX_TREE_NODES` unless a lower cap is given: each record adds at most one node plus one per
 * group level it opens.
 */
export const EDIFACT_LIMITS = Object.freeze({
  /** Bytes in one segment, terminator included. */
  maxSegmentBytes: 1_048_576,
  /** Data elements in one segment, the tag not counted. */
  maxElements: 999,
  /** Components in one element repetition. */
  maxComponents: 999,
  /** Repetitions of one element. */
  maxRepetitions: MAX_FIELD_REPEAT,
  /** Records one input may yield under `grammar`; `maxNodes` may only lower the tree cap. */
  maxRecords(grammar: CodecGrammar, maxNodes = MAX_TREE_NODES): number {
    const cap = Math.min(maxNodes, MAX_TREE_NODES);
    return Math.floor((cap - 1) / (1 + groupDepth(grammar.grammar.structure ?? [])));
  },
});

interface StructureLike {
  readonly children?: readonly StructureLike[];
}

function groupDepth(nodes: readonly StructureLike[]): number {
  let depth = 0;
  for (const node of nodes) {
    if (node.children !== undefined) depth = Math.max(depth, 1 + groupDepth(node.children));
  }
  return depth;
}
