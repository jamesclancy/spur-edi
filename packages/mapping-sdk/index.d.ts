/**
 * Spur mapping SDK: the type contract every tenant mapping is written against (spec section 10).
 *
 * FROZEN after Phase 0. Change it only through an approved change request in specs/cr/, and
 * regenerate etc/mapping-sdk.api.md in the same pull request.
 *
 * The sandbox supplies the runtime (REQ-SCR-005). Mappings see only what this file declares:
 * no network, timers, process, file system or environment (REQ-SCR-004).
 *
 * @packageDocumentation
 */

/**
 * The editypes of v1.1 (Q-014, CR-043). Must equal `Editype` in `@spur/domain`.
 * @public
 */
export type Editype =
  | 'edifact'
  | 'x12'
  | 'xml'
  | 'json'
  | 'csv'
  | 'fixed'
  | 'raw'
  | 'idoc'
  | 'tradacoms'
  | 'xlsx'
  | 'template';

/**
 * Registry of message types with typed paths (REQ-GRM-013, Q-014). Empty here; grammar-generated
 * declarations augment it, one entry per message type:
 *
 * ```ts
 * declare module '@spur/mapping-sdk' {
 *   interface MessageTypes {
 *     ORDERS_D96A: { paths: 'BGM' | 'SG25/LIN' | ...; fields: '1004' | 'C212.7140' | ... };
 *   }
 * }
 * ```
 *
 * A message type that is not registered keeps plain `string` paths and fields.
 * @public
 */
// biome-ignore lint/suspicious/noEmptyInterface: registry interface that generated types augment
export interface MessageTypes {}

/**
 * Path type for message type `M`: its registered `paths`, or `string` when `M` is not registered.
 * @public
 */
export type PathOf<M extends string> = [M] extends [keyof MessageTypes]
  ? MessageTypes[M] extends { paths: infer P extends string }
    ? P
    : string
  : string;

/**
 * Field address type for message type `M`: its registered `fields`, or `string` when `M` is not
 * registered.
 * @public
 */
export type FieldOf<M extends string> = [M] extends [keyof MessageTypes]
  ? MessageTypes[M] extends { fields: infer F extends string }
    ? F
    : string
  : string;

/**
 * Arbitrary-precision decimal for quantities and amounts (REQ-CON-005). The sandbox supplies a
 * `decimal.js` instance; this interface lists the members mappings may rely on.
 * @public
 */
export interface Decimal {
  abs(): Decimal;
  negated(): Decimal;
  plus(n: DecimalValue): Decimal;
  minus(n: DecimalValue): Decimal;
  times(n: DecimalValue): Decimal;
  dividedBy(n: DecimalValue): Decimal;
  modulo(n: DecimalValue): Decimal;
  ceil(): Decimal;
  floor(): Decimal;
  round(): Decimal;
  truncated(): Decimal;
  toDecimalPlaces(decimalPlaces?: number, rounding?: number): Decimal;
  toSignificantDigits(significantDigits?: number, rounding?: number): Decimal;
  comparedTo(n: DecimalValue): number;
  equals(n: DecimalValue): boolean;
  greaterThan(n: DecimalValue): boolean;
  greaterThanOrEqualTo(n: DecimalValue): boolean;
  lessThan(n: DecimalValue): boolean;
  lessThanOrEqualTo(n: DecimalValue): boolean;
  isZero(): boolean;
  isNegative(): boolean;
  isPositive(): boolean;
  isInteger(): boolean;
  isFinite(): boolean;
  isNaN(): boolean;
  decimalPlaces(): number;
  toFixed(decimalPlaces?: number, rounding?: number): string;
  toPrecision(significantDigits?: number, rounding?: number): string;
  toNumber(): number;
  toString(): string;
  toJSON(): string;
  valueOf(): string;
}

/**
 * A value accepted wherever a {@link Decimal} operand is expected.
 * @public
 */
export type DecimalValue = string | number | Decimal;

/**
 * A scalar field value. `null` clears a field; `undefined` leaves it unset.
 * @public
 */
export type FieldValue = string | number | Decimal | null | undefined;

/**
 * Field address to value. Nested objects and arrays are for JSON and XML targets (Q-014).
 * @public
 */
export interface Fields {
  [field: string]: FieldValue | Fields | ReadonlyArray<FieldValue | Fields>;
}

/**
 * A trading partner as the route resolved it.
 * @public
 */
export interface PartnerInfo {
  readonly code: string;
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/**
 * An interchange party identifier with its qualifier.
 * @public
 */
export interface Identifier {
  readonly qualifier: string;
  readonly value: string;
}

/**
 * Declares a mapping. `from` and `to` message types flow into `map`'s parameters.
 * @public
 */
export function defineMapping<From extends string = string, To extends string = string>(
  def: MappingDef<From, To>,
): MappingDef<From, To>;

/**
 * A mapping module's default export.
 * @public
 */
export interface MappingDef<From extends string = string, To extends string = string> {
  from: { editype: Editype; messageType: From };
  to: { editype: Editype; messageType: To };
  // biome-ignore lint/suspicious/noConfusingVoidType: section 10 contract return type
  map(input: Doc<From>, ctx: MapContext<To>): void | Doc | Doc[];
}

/**
 * A document tree, input or output.
 * @public
 */
export interface Doc<M extends string = string> {
  readonly editype: Editype;
  readonly messageType: M;
  one(path: PathOf<M>): DocNode<M> | null;
  all(path: PathOf<M>): DocNode<M>[];
  count(path: PathOf<M>): number;
  value(path: PathOf<M>, field: FieldOf<M>): string | null;
  /** Throws `FIELD_MISSING` when the field is absent. */
  require(path: PathOf<M>, field: FieldOf<M>): string;
  decimal(path: PathOf<M>, field: FieldOf<M>): Decimal | null;
  /** Creates missing parent groups. */
  add(path: PathOf<M>, fields?: Fields): DocNode<M>;
  /** Updates the first match or creates it. */
  set(path: PathOf<M>, fields: Fields): DocNode<M>;
  remove(path: PathOf<M>): number;
}

/**
 * One record instance in a document tree.
 * @public
 */
export interface DocNode<M extends string = string> {
  readonly rec: string;
  get(field: FieldOf<M>): string | null;
  set(field: FieldOf<M>, value: string | number | Decimal | null): DocNode<M>;
  one(relPath: PathOf<M>): DocNode<M> | null;
  all(relPath: PathOf<M>): DocNode<M>[];
  add(relPath: PathOf<M>, fields?: Fields): DocNode<M>;
  remove(): void;
}

/**
 * Everything a mapping may use besides its input. `To` is the route's target message type.
 * @public
 */
export interface MapContext<To extends string = string> {
  readonly route: { code: string };
  readonly partners: { from: PartnerInfo; to: PartnerInfo };
  readonly envelope: {
    controlRef?: string;
    test: boolean;
    sender?: Identifier;
    receiver?: Identifier;
  };
  /** A new empty document; without `target`, of the mapping's `to` type. */
  newDoc<T extends string = To>(target?: { editype: Editype; messageType: T }): Doc<T>;
  emit(doc: Doc, opts?: { toPartner?: string; businessRef?: string; filenameHint?: string }): void;
  /** Runs `doc` through another translation. */
  chain(doc: Doc, opts?: { alt?: string }): void;
  setBusinessRef(ref: string): void;
  codes: {
    lookup(list: string, key: string, column?: string): string | null;
    reverse(list: string, value: string, column?: string): string | null;
    require(list: string, key: string, column?: string): string;
  };
  counters: {
    next(key: string, opts?: { pad?: number; reset?: 'never' | 'daily' | 'yearly' }): string;
  };
  state: {
    get<T = unknown>(ns: string, key: string): T | null;
    set(ns: string, key: string, value: unknown, opts?: { ttlSeconds?: number }): void;
    delete(ns: string, key: string): void;
  };
  log: {
    info(msg: string, data?: object): void;
    warn(msg: string, data?: object): void;
  };
  /** ISO instant of the run clock. */
  now(): string;
  fmt: {
    date(v: string | null, from: string, to: string): string | null;
    decimal(v: string | null, places: number): string | null;
    pad(v: string, len: number, ch?: string, side?: 'left' | 'right'): string;
  };
  /** The input becomes `discarded`. */
  skip(reason: string): never;
  /** Fails the document with `MAPPING_FAILED` and the tenant's code. */
  fail(code: string, message: string): never;
}

/**
 * The three kinds of hook script (REQ-SCR-012, CR-030).
 * @public
 */
export type HookKind = 'outboundFilename' | 'routeFilter' | 'envelopeOverride';

/**
 * Read-only context for hooks: no counters, no state writes, no emit, chain or skip (REQ-SCR-012).
 * @public
 */
export interface HookContext {
  readonly route: { code: string };
  readonly partners: { from: PartnerInfo; to: PartnerInfo };
  readonly envelope: {
    controlRef?: string;
    test: boolean;
    sender?: Identifier;
    receiver?: Identifier;
  };
  codes: MapContext['codes'];
  state: { get<T = unknown>(ns: string, key: string): T | null };
  log: MapContext['log'];
  now(): string;
  fmt: MapContext['fmt'];
  fail(code: string, message: string): never;
}

/**
 * What a filename hook sees about the outbound file.
 * @public
 */
export interface HookFileInfo {
  readonly editype: Editype;
  readonly messageType: string;
  readonly artifactId: string;
  readonly controlRef?: string;
  readonly businessRef?: string;
  readonly filenameHint?: string; // from ctx.emit(doc, { filenameHint })
  readonly templateName?: string; // the channel template's rendered name, when the channel has one
}

/**
 * A hook that names an outbound file.
 * @public
 */
export interface OutboundFilenameHook {
  kind: 'outboundFilename';
  filename(file: HookFileInfo, ctx: HookContext): string;
}

/**
 * A hook that decides whether an outbound leg sends a document.
 * @public
 */
export interface RouteFilterHook {
  kind: 'routeFilter';
  matches(doc: Doc, ctx: HookContext): boolean;
}

/**
 * A hook that overrides envelope fields.
 * @public
 */
export interface EnvelopeOverrideHook {
  kind: 'envelopeOverride';
  /** Field address (for example `ISA06`, `UNB.S002.0004`) to value; only addresses the profile allows. */
  fields(doc: Doc, ctx: HookContext): Record<string, string>;
}

/**
 * A hook module's default export.
 * @public
 */
export type HookDef = OutboundFilenameHook | RouteFilterHook | EnvelopeOverrideHook;

/**
 * Declares a hook. The literal `kind` of `def` is kept in the result.
 * @public
 */
export function defineHook<H extends HookDef>(def: H): H;
