// The graph the visual mapper edits (WP-830, REQ-WEB-015), hardened from the WP-710 spike. It is
// never stored: the TypeScript mapping script stays the only stored form, and the graph is parsed
// from it and printed back to it. Anything the graph has no shape for is kept as verbatim code.
// This module has no runtime dependency, so the console can use the types and the printer
// without loading the TypeScript compiler (Q-970).

export interface MessageRef {
  editype: string;
  messageType: string;
}

/** Offsets into the parsed source, `start` inclusive and `end` exclusive (used by WP-831). */
export interface Span {
  start: number;
  end: number;
}

export interface MappingGraph {
  kind: 'mapping';
  /** Imports, helpers and comments before `export default`, verbatim. */
  preamble: string;
  from: MessageRef;
  to: MessageRef;
  /** `map`'s two parameters as written, usually `inn` and `ctx`. */
  params: [string, string];
  body: Step[];
}

/** Why a script has no graph: not one `defineMapping` default export, or a syntax error. */
export interface ParseFailure {
  kind: 'failure';
  reason: string;
  span?: Span;
}

/**
 * One statement of `map`, in source order: order is behaviour (`setBusinessRef`, counter call
 * indexes, state reads after writes), so steps never move. `note` holds the comments written above
 * the statement; `span` is the statement's text in the parsed source.
 */
export type Step = (
  | { kind: 'bind'; name: string; mutable: boolean; value: Expr }
  | { kind: 'loop'; item: string; over: Expr; body: Step[] }
  | { kind: 'guard'; when: Expr; stop: Step }
  | { kind: 'effect'; expr: Expr }
  | { kind: 'return'; value: Expr | null }
  | { kind: 'continue' }
  /**
   * A statement with no graph shape, verbatim. `semicolon` marks one that ended by automatic
   * semicolon insertion; the printer writes the `;`, because the next printed statement may
   * start with a token that would otherwise continue it.
   */
  | { kind: 'code'; text: string; semicolon?: true }
) & { note?: string; span?: Span };

export type BinaryOp = '||' | '&&' | '??' | '===' | '!==' | '+';

export type Expr =
  /** A finite number, a string, a boolean or null. */
  | { kind: 'lit'; value: string | number | boolean | null }
  /** An identifier or a plain property chain: `po`, `ctx.partners.from.code`. */
  | { kind: 'ref'; path: string[] }
  /** `target.method(args)`, `target?.method(args)`, or `method(args)` when target is null. */
  | { kind: 'call'; target: Expr | null; method: string; optional: boolean; args: Expr[] }
  | { kind: 'object'; fields: Array<{ key: string; value: Expr }> }
  | { kind: 'array'; items: Expr[] }
  | { kind: 'not'; operand: Expr }
  /** A template literal: raw text parts around inserted values (`parts.length = values + 1`). */
  | { kind: 'template'; parts: string[]; values: Expr[] }
  | { kind: 'binary'; op: BinaryOp; left: Expr; right: Expr }
  /**
   * Anything else, verbatim (spreads, arrows, type arguments, assignments, optional chains,
   * parentheses that matter). `level` is its precedence (see `Level`), so the printer knows
   * when it needs parentheses.
   */
  | { kind: 'code'; text: string; level: Level };

/**
 * Expression precedence, lowest first:
 * - 0: comma;
 * - 1: assignment, arrow, conditional, yield, spread;
 * - 2: binary operators, `as`, `satisfies`, instantiation expressions (`f<T>`);
 * - 3: unary (`!x`, `-x`, `typeof x`, `x++`), and expressions that are valid operands but not
 *   call targets: number literals (`1.toFixed()`), `new X` without arguments (`new Date.x()` is
 *   `new (Date.x)()`), and object, function and class expressions (not at statement start);
 * - 4: member access, calls, `new X()` and primaries, which take `.name` without parentheses.
 */
export type Level = 0 | 1 | 2 | 3 | 4;

/** Doc and DocNode methods that read the input tree. */
export const READ_METHODS: ReadonlySet<string> = new Set([
  'one',
  'all',
  'count',
  'value',
  'require',
  'decimal',
  'get',
]);
/** Doc and DocNode methods that write the output tree. */
export const WRITE_METHODS: ReadonlySet<string> = new Set(['add', 'set']);

export const isParseFailure = (result: MappingGraph | ParseFailure): result is ParseFailure =>
  result.kind === 'failure';
