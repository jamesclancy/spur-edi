// The graph a visual mapper would edit (WP-710, Q-747 point 1). It is not stored anywhere: the
// TypeScript mapping script stays the only stored form, and the graph is parsed from it and
// printed back to it. Anything the graph has no shape for is kept as verbatim code. What the
// round trip is proven to preserve, and its known limits, are in docs/spikes/visual-mapping.md.

export interface MessageRef {
  editype: string;
  messageType: string;
}

export interface MappingGraph {
  /** Imports and comments before `export default`, verbatim. */
  preamble: string;
  from: MessageRef;
  to: MessageRef;
  /** The names of `map`'s two parameters, usually `inn` and `ctx`. */
  params: [string, string];
  body: Step[];
}

/** One statement of `map`. `note` holds the comments written above it. */
export type Step = (
  | { kind: 'bind'; name: string; mutable: boolean; value: Expr }
  | { kind: 'loop'; item: string; over: Expr; body: Step[] }
  | { kind: 'guard'; when: Expr; stop: Step }
  | { kind: 'effect'; expr: Expr }
  | { kind: 'return'; value: Expr | null }
  | { kind: 'continue' }
  | { kind: 'code'; text: string }
) & { note?: string };

export type BinaryOp = '||' | '&&' | '??' | '===' | '!==' | '+';

export type Expr =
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
   * Anything else (spreads, arrows, type arguments, assignments, optional property chains),
   * verbatim. `level` is its precedence (see `Level`), so the printer knows when it needs
   * parentheses.
   */
  | { kind: 'code'; text: string; level: Level };

/**
 * Expression precedence, lowest first: 0 comma; 1 assignment, arrow, conditional, yield, spread;
 * 2 binary operators and `as`; 3 unary (`!x`, `typeof x`, `await x`, `x++`); 4 member access,
 * calls and primaries, which take `.name` without parentheses.
 */
export type Level = 0 | 1 | 2 | 3 | 4;

/** Doc and DocNode methods that read the input tree. */
export const READ_METHODS = new Set(['one', 'all', 'count', 'value', 'require', 'decimal', 'get']);
/** Doc and DocNode methods that write the output tree. */
export const WRITE_METHODS = new Set(['add', 'set']);
