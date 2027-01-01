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

/**
 * Where a block's text sits in the parsed source (WP-831): `open` is the end of the line that
 * opens it (after the `{` and any comments on that line), `tail` the end of its last statement's
 * line (its own `open` when it is empty), and `close` the offset of its `}`. The text from
 * `tail` to `close` holds the comments after the last statement.
 */
export interface BlockLayout {
  open: number;
  tail: number;
  close: number;
}

/**
 * Where a step's text and the text around it sit in the parsed source (WP-831). `[lead, start)`
 * holds the line break, the comments above the step (its `note`) and its indentation;
 * `[start, end)` is the statement; `[end, trail)` the comments after it on its line. `asi` marks a
 * statement ended by automatic semicolon insertion. A loop's `head` places its body; its head text
 * is `[start, head.open)`.
 *
 * Unlike `span`, a layout stays when the step's content changes, so a reprinted step keeps the
 * comments around it. An edit that changes a loop's `item` or `over` drops the loop's `head`.
 */
export interface StepLayout {
  lead: number;
  start: number;
  end: number;
  trail: number;
  asi?: true;
  head?: BlockLayout;
}

/**
 * Where the parsed module's text sits (WP-831): `start` is the offset of `export default`, `body`
 * places `map`'s body, and `length` and `hash` identify the source, so a printer given another
 * text as the original ignores the layout. An edit that changes `from`, `to` or `params` drops it.
 */
export interface MappingLayout {
  start: number;
  body: BlockLayout;
  length: number;
  hash: number;
  /**
   * The layout block at its fixed place (WP-924), usable or not: `lead` is its line break,
   * `[start, end)` its comment. A change of positions rewrites or removes only this text.
   */
  block?: { lead: number; start: number; end: number };
  /** The parsed positions as the block held them (`positionsText`), when it was usable. */
  positions?: string;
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
  /** Set by the parser, for the span-preserving printer (WP-831). */
  layout?: MappingLayout;
  /**
   * Canvas node positions by node key, from the script's `spur-layout` block (WP-924, Q-1170).
   * Undefined when the script has no usable block; `setPositions` and `resetPositions` set it.
   */
  positions?: Readonly<Record<string, { x: number; y: number }>>;
  /** Why the script's layout block is ignored, when it has one that cannot be used (WP-924). */
  layoutWarning?: string;
  /** How many positions the last `setPositions` dropped to keep the block under its cap. */
  positionsDropped?: number;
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
 * the statement; `span` is the statement's text in the parsed source. An edit that changes a step
 * drops its `span` (and, for a step inside a loop, the loop's), so the printer reprints it;
 * `layout` places the text around it (WP-831).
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
) & { note?: string; span?: Span; layout?: StepLayout };

export type BinaryOp = '||' | '&&' | '??' | '===' | '!==' | '+';

export type Expr =
  /**
   * A finite number, a string, a boolean or null. `raw` is the literal as written when the printer
   * would spell it differently (`0x10`, `"x"`); the printer keeps it while it still means `value`.
   */
  | { kind: 'lit'; value: string | number | boolean | null; raw?: string }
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

/** FNV-1a over the UTF-16 code units of a source, to tell the parsed text from another. */
export function hashSource(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return hash;
}

export const isParseFailure = (result: MappingGraph | ParseFailure): result is ParseFailure =>
  result.kind === 'failure';
