// TypeScript types for a grammar document (section 9). Hand-written to match
// schema/grammar.v1.json; test/contract/drift.test.ts fails if the two drift apart.
import type { Editype } from '@spur/domain';

export type { Editype };

/** Field types: AN text, A letters, N implied-decimal integer, R decimal, ID code, DT date, TM time, B binary. */
export const FIELD_TYPES = ['AN', 'A', 'N', 'R', 'ID', 'DT', 'TM', 'B'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** Implementation-guide usage, separate from `req` and `min` (section 9). */
export const USAGES = ['required', 'recommended', 'optional', 'not-used'] as const;
export type Usage = (typeof USAGES)[number];

export type StrictnessLevel = 'error' | 'warn';
/** Envelope kinds; `tradacoms` and `idoc` from CR-043. */
export type EnvelopeKind = 'edifact' | 'x12' | 'tradacoms' | 'idoc';
export type DecimalMark = '.' | ',';
export type Align = 'left' | 'right';

/** Documentation properties allowed on grammar, group, record, composite and field (REQ-GRM-015). */
export interface Documentation {
  /** Short name. */
  title?: string;
  /** Markdown, at most 4,000 characters. */
  description?: string;
  usage?: Usage;
  example?: string;
  notes?: string;
  /** Links (URIs). */
  seeAlso?: string[];
  deprecated?: { reason: string };
}

/** `"<editype>/<messageType>@<version>"`, the `@<version>` part optional. */
export type GrammarRefString = `${Editype}/${string}`;

export interface GrammarRefObject {
  editype: Editype;
  messageType: string;
  version?: number;
}

export type GrammarRef = GrammarRefString | GrammarRefObject;

export interface Separators {
  segment?: string;
  element?: string;
  component?: string;
  repetition?: string;
  release?: string;
  /** TRADACOMS: the character between a segment tag and its first element (CR-043). */
  tag?: string;
}

export interface Strictness {
  unknownRecord?: StrictnessLevel;
  length?: StrictnessLevel;
  mandatory?: StrictnessLevel;
  codes?: StrictnessLevel;
}

export interface Syntax {
  charset?: string;
  separators?: Separators;
  decimalMark?: DecimalMark;
  strictness?: Strictness;
  /** CSV: 1-based column that holds the record id. */
  recordIdColumn?: number;
  /** CSV: the first line is a header row. */
  header?: boolean;
  /** CSV: quote character. */
  quote?: string;
  /** CSV: column delimiter. */
  delimiter?: string;
  /** Fixed-width: where the record id sits in each line (1-based start). */
  recordId?: { start: number; length: number };
  /** XML: root element name. */
  root?: string;
  /** XML: namespace URI by prefix. */
  namespaces?: Record<string, string>;
  /** X12: the ST01 value of this grammar's transaction set (CR-028). */
  transactionSetId?: string;
  /** X12: the version this grammar describes, GS08 / ST03 family (CR-028). */
  x12Version?: X12Version;
  /** xlsx: the worksheet, a name (1 to 31 characters) or a 1-based index; default the first (CR-043). */
  sheet?: string | number;
  /** template: the template text, at most 64 KiB; required in a base `template` grammar (CR-043). */
  template?: string;
}

/** X12 versions a grammar may name in `syntax.x12Version` (CR-028). */
export type X12Version = '00401' | '00501';

export interface Envelope {
  kind: EnvelopeKind;
  documentStart: string;
  documentEnd: string;
}

export interface RecordNode extends Documentation {
  record: string;
  /** Defaults to 0. */
  min?: number;
  /** Defaults to 1. */
  max?: number;
  group?: never;
  children?: never;
}

export interface GroupNode extends Documentation {
  group: string;
  min?: number;
  max?: number;
  /** The first child identifies the group. */
  children: StructureNode[];
  record?: never;
}

export type StructureNode = RecordNode | GroupNode;

/** Properties shared by fields and composite sub-fields. */
interface FieldCommon extends Documentation {
  /** Field id; XML attribute fields use `@name`. */
  id: string;
  /** Optional machine name; no effect on parsing or output in v1. */
  name?: string;
  req?: boolean;
  min?: number;
  max?: number;
  decimals?: number;
  /** Date or time format. */
  format?: string;
  /** Code list id (REQ-CL-002). */
  codes?: string;
  /** Maximum repetitions. */
  repeat?: number;
  /** Fixed-width: 1-based start column. */
  start?: number;
  /** Fixed-width: width in characters. */
  length?: number;
  /** Fixed-width: pad character. */
  pad?: string;
  /** Fixed-width: alignment. */
  align?: Align;
}

/** A composite sub-field; composites nest one level only. */
export interface SubField extends FieldCommon {
  type: FieldType;
}

export interface SimpleField extends FieldCommon {
  type: FieldType;
  composite?: never;
}

export interface CompositeField extends FieldCommon {
  composite: SubField[];
  type?: never;
}

export type Field = SimpleField | CompositeField;

export interface RecordDef extends Documentation {
  /** Required in a base grammar; an overlay record may carry documentation only. */
  fields?: Field[];
  /** Fixed-width: the record id value at `syntax.recordId`. */
  recordId?: string;
}

export interface GrammarDocument extends Documentation {
  grammar: 1;
  editype: Editype;
  messageType: string;
  version: number;
  /** Null (or absent) for a base grammar; a ref for an overlay (REQ-GRM-002). */
  extends?: GrammarRef | null;
  /** Required in a base grammar. */
  syntax?: Syntax;
  envelope?: Envelope;
  /** Required in a base grammar. */
  structure?: StructureNode[];
  /** Required in a base grammar. */
  records?: Record<string, RecordDef>;
}

/** One validation problem. `path` is a JSON Pointer into the grammar document. */
export interface GrammarIssue {
  path: string;
  message: string;
  keyword: string;
  /** 1-based line inside the value at `path`, for issues in a text such as a template (WP-706). */
  line?: number;
  /** 1-based column inside the value at `path`, with `line`. */
  column?: number;
}
