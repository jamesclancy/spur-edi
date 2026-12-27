// Issue catalogue (WP-110): one entry per kind of problem the engine reports, with its section 8
// error code, the strictness key that decides error versus warning, and a message template.
// Templates take grammar data only (record id, field address, limits, code list id, format), never
// a field value, so messages are safe to log and show (REQ-CON-004, REQ-CON-008).
import type { ErrorCode, ErrorSeverity } from '@spur/domain';
import type { FieldType, GrammarDocument, Strictness } from '@spur/grammar';
import type { Issue } from './issue.ts';

/** Parameters every record-level kind takes. */
export interface RecordParams {
  readonly recordId: string;
}

/** Parameters every field-level kind takes: `field` is a field address such as `C002.1001`. */
export interface FieldParams extends RecordParams {
  readonly field: string;
}

/** What an issue is about: a record (or group), or a field of a record. */
export type IssueSubject = 'record' | 'field';

export interface IssueKindSpec<P extends RecordParams> {
  /** Section 8 error code. */
  readonly code: ErrorCode;
  /** The strictness key that decides the severity; kinds without one are always errors. */
  readonly strictness?: keyof Strictness;
  readonly subject: IssueSubject;
  readonly message: (params: P) => string;
}

const kind = <P extends RecordParams>(spec: IssueKindSpec<P>): IssueKindSpec<P> => spec;

const TYPE_NAMES: Record<FieldType, string> = {
  AN: 'text',
  A: 'alphabetic',
  N: 'integer',
  R: 'decimal',
  ID: 'code',
  DT: 'date',
  TM: 'time',
  B: 'binary',
};

const at = (p: FieldParams): string => `Field ${p.field} of record ${p.recordId}`;

/** Every issue kind, by name. */
export const ISSUE_KINDS = {
  'field.missing': kind<FieldParams>({
    code: 'FIELD_INVALID',
    strictness: 'mandatory',
    subject: 'field',
    message: (p) => `Mandatory field ${p.field} of record ${p.recordId} is missing`,
  }),
  'field.tooShort': kind<FieldParams & { min: number }>({
    code: 'FIELD_INVALID',
    strictness: 'length',
    subject: 'field',
    message: (p) => `${at(p)} is shorter than the minimum of ${p.min} characters`,
  }),
  'field.tooLong': kind<FieldParams & { max: number }>({
    code: 'FIELD_INVALID',
    strictness: 'length',
    subject: 'field',
    message: (p) => `${at(p)} is longer than the maximum of ${p.max} characters`,
  }),
  'field.badType': kind<FieldParams & { type: FieldType }>({
    code: 'FIELD_INVALID',
    subject: 'field',
    message: (p) => `${at(p)} is not a valid ${p.type} (${TYPE_NAMES[p.type]}) value`,
  }),
  'field.tooManyDecimals': kind<FieldParams & { decimals: number }>({
    code: 'FIELD_INVALID',
    subject: 'field',
    message: (p) => `${at(p)} has more than ${p.decimals} decimal places`,
  }),
  'field.badFormat': kind<FieldParams & { format: string }>({
    code: 'FIELD_INVALID',
    subject: 'field',
    message: (p) => `${at(p)} does not match the format ${p.format}`,
  }),
  'field.tooManyRepeats': kind<FieldParams & { max: number }>({
    code: 'FIELD_INVALID',
    subject: 'field',
    message: (p) => `${at(p)} repeats more than ${p.max} times`,
  }),
  'field.badShape': kind<FieldParams & { expected: 'simple' | 'composite' }>({
    code: 'FIELD_INVALID',
    subject: 'field',
    message: (p) => `${at(p)} must be a ${p.expected} field`,
  }),
  'field.badCode': kind<FieldParams & { codeList: string }>({
    code: 'FIELD_INVALID',
    strictness: 'codes',
    subject: 'field',
    message: (p) => `${at(p)} holds a code that is not in code list ${p.codeList}`,
  }),
  'codeList.missing': kind<FieldParams & { codeList: string }>({
    code: 'CONFIG_INVALID',
    subject: 'field',
    message: (p) =>
      `Code list ${p.codeList} used by field ${p.field} of record ${p.recordId} is not configured`,
  }),
  'record.unknown': kind<RecordParams>({
    code: 'PARSE_STRUCTURE',
    strictness: 'unknownRecord',
    subject: 'record',
    message: (p) => `Record ${p.recordId} is not defined in the grammar structure`,
  }),
  'record.outOfOrder': kind<RecordParams>({
    code: 'PARSE_STRUCTURE',
    subject: 'record',
    message: (p) => `Record ${p.recordId} is out of order`,
  }),
  // Q-866: a record node with `c`, even an empty one a mapping's remove() left behind. Writers
  // treat any node with `c` as a group, so the record would be dropped from the output.
  'record.hasChildren': kind<RecordParams>({
    code: 'PARSE_STRUCTURE',
    subject: 'record',
    message: (p) => `Record ${p.recordId} must not contain child records or an empty child list`,
  }),
  'record.tooMany': kind<RecordParams & { max: number }>({
    code: 'PARSE_STRUCTURE',
    subject: 'record',
    message: (p) => `Record ${p.recordId} repeats more than ${p.max} times`,
  }),
  'record.missing': kind<RecordParams & { count: number; min: number }>({
    code: 'PARSE_STRUCTURE',
    subject: 'record',
    message: (p) =>
      `Mandatory record ${p.recordId} occurs ${p.count} times, at least ${p.min} required`,
  }),
  'group.tooMany': kind<RecordParams & { group: string; max: number }>({
    code: 'PARSE_STRUCTURE',
    subject: 'record',
    message: (p) => `Group ${p.group} repeats more than ${p.max} times`,
  }),
  'group.missing': kind<RecordParams & { group: string; count: number; min: number }>({
    code: 'PARSE_STRUCTURE',
    subject: 'record',
    message: (p) =>
      `Mandatory group ${p.group} occurs ${p.count} times, at least ${p.min} required`,
  }),
  // CR-028: the grammar data in the message is the expected id, never the ST01 that was read.
  'envelope.transactionSetMismatch': kind<RecordParams & { transactionSetId: string }>({
    code: 'PARSE_STRUCTURE',
    strictness: 'codes',
    subject: 'record',
    message: (p) =>
      `Transaction set id ST01 does not match the grammar transaction set id ${p.transactionSetId}`,
  }),
  'envelope.countMismatch': kind<RecordParams & { counted: string }>({
    code: 'ENVELOPE_INVALID',
    subject: 'record',
    message: (p) => `The count in trailer ${p.recordId} does not match the ${p.counted} counted`,
  }),
  'envelope.referenceMismatch': kind<RecordParams & { header: string }>({
    code: 'ENVELOPE_INVALID',
    subject: 'record',
    message: (p) =>
      `The control reference in trailer ${p.recordId} does not match header ${p.header}`,
  }),
  // Q-825: TRADACOMS MHD message references run 1..n within each transmission.
  'envelope.sequenceMismatch': kind<RecordParams>({
    code: 'ENVELOPE_INVALID',
    subject: 'record',
    message: (p) =>
      `The message reference in ${p.recordId} does not continue the transmission's 1..n sequence`,
  }),
} as const;

export type IssueKind = keyof typeof ISSUE_KINDS;

/** The parameters a kind's message template takes. */
export type IssueParams<K extends IssueKind> = Parameters<(typeof ISSUE_KINDS)[K]['message']>[0];

/** Where an issue was found. `segment` and `offset` stay unset for trees without source bytes. */
export interface IssueLocation {
  /** Node path of the record, for example `SG25[3]/QTY[1]`. */
  readonly nodePath: string;
  readonly segment?: number;
  readonly offset?: number;
}

/**
 * Severity of `kind` under the grammar's strictness: kinds without a strictness key are always
 * errors. SPEC-Q-126: an unset strictness key counts as `error` (the strictest reading, as for
 * `unknownRecord` in WP-102).
 */
export function issueSeverity(
  kind: IssueKind,
  grammar: Pick<GrammarDocument, 'syntax'>,
): ErrorSeverity {
  const key: keyof Strictness | undefined = ISSUE_KINDS[kind].strictness;
  if (key === undefined) return 'error';
  return grammar.syntax?.strictness?.[key] === 'warn' ? 'warning' : 'error';
}

export interface CreateIssueOptions {
  /** Decides the severity through `issueSeverity`. */
  readonly grammar: Pick<GrammarDocument, 'syntax'>;
  /** Replaces the kind's code, for example `SERIALIZE_INVALID` when checking output trees. */
  readonly code?: ErrorCode;
}

/** Builds an issue of `kind` with its catalogue code, strictness severity and message. */
export function createIssue<K extends IssueKind>(
  kind: K,
  params: IssueParams<K>,
  location: IssueLocation,
  options: CreateIssueOptions,
): Issue {
  const spec = ISSUE_KINDS[kind] as IssueKindSpec<IssueParams<K>>;
  const field = spec.subject === 'field' ? (params as FieldParams).field : undefined;
  return {
    code: options.code ?? spec.code,
    severity: issueSeverity(kind, options.grammar),
    kind,
    message: spec.message(params),
    recordId: params.recordId,
    nodePath: location.nodePath,
    ...(field === undefined ? {} : { field }),
    ...(location.segment === undefined ? {} : { segment: location.segment }),
    ...(location.offset === undefined ? {} : { offset: location.offset }),
  };
}
