/**
 * Field address (section 9): `1004` (simple), `C002.1001` (composite.sub), `C516[1].5025`
 * (repeated composite) and `1004[2]` (repeated simple field). `repeat` is 1-based.
 */
export interface FieldAddress {
  readonly field: string;
  readonly repeat?: number;
  readonly sub?: string;
}

export type FilterOperator = '=' | '!=';

/** `[fieldAddr = literal]` or `[fieldAddr != literal]`. */
export interface PathFilter {
  readonly address: FieldAddress;
  readonly op: FilterOperator;
  readonly value: string;
}

/** `[n]` (1-based) or `[last]`. Applies to the nodes left after the step's filters (Q-029). */
export type PathIndex = number | 'last';

/** `step := NAME filter* index?` */
export interface PathStep {
  readonly name: string;
  readonly filters: readonly PathFilter[];
  readonly index?: PathIndex;
}

/** `path := step ('/' step)*` */
export interface Path {
  readonly steps: readonly PathStep[];
}
