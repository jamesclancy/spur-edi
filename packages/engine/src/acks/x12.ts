import { SpurError } from '@spur/domain';
import type { FieldValue, FunctionalGroupInfo, InterchangeInfo, Issue, Node } from '@spur/edi-core';
import {
  type EffectiveGrammar,
  type GrammarDocument,
  type GroupNode,
  grammarSource,
  loadGrammar,
  type StructureNode,
} from '@spur/grammar';
import type { AckStatus, DocumentAck, SegmentNote } from './results.ts';

// SPEC-Q-276: points 2 and 3. The records of a 997 or 999 are found by their place in the tenant's
// grammar, so no transaction-set definition is in the code (ADR-012, Q-007). The status and error
// codes below are the values partners expect in them.

const STATUS: Record<AckStatus, string> = {
  accepted: 'A',
  'accepted-with-errors': 'E',
  rejected: 'R',
};

type Kind = NonNullable<Issue['kind']>;

const SEGMENT_CODES: Partial<Record<Kind, string>> = {
  'record.unknown': '1',
  'record.missing': '3',
  'group.missing': '3',
  'group.tooMany': '4',
  'record.tooMany': '5',
  'record.outOfOrder': '7',
};
const ELEMENT_ERRORS = '8';

const ELEMENT_CODES: Partial<Record<Kind, string>> = {
  'field.missing': '1',
  'field.tooShort': '4',
  'field.tooLong': '5',
  'field.badCode': '7',
  'codeList.missing': '7',
  'field.tooManyRepeats': '12',
};
const INVALID_CHARACTER = '6';

const SET_CODES: Partial<Record<Kind, string>> = {
  'envelope.transactionSetMismatch': '1',
  'envelope.referenceMismatch': '3',
  'envelope.countMismatch': '4',
};
const SEGMENTS_IN_ERROR = '5';

const GROUP_CODES: Partial<Record<Kind, string>> = {
  'envelope.referenceMismatch': '4',
  'envelope.countMismatch': '5',
};

const INTERCHANGE_CODES: Partial<Record<Kind, string>> = {
  'envelope.referenceMismatch': '001',
  'envelope.countMismatch': '021',
};
const NO_ERROR = '000';
const INVALID_STRUCTURE = '022';

const isGroup = (node: StructureNode | undefined): node is GroupNode => node?.group !== undefined;

/** The value of a header element read by position, or undefined. */
export function element(
  fields: Readonly<Record<string, FieldValue>>,
  id: string,
): string | undefined {
  const value = fields[id];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Where the records of an acknowledgement are in its grammar. */
export interface Layout {
  readonly groupResponse: string;
  readonly sets: GroupNode;
  readonly setResponse: string;
  readonly notes: GroupNode;
  readonly segmentNote: string;
  /** Set when the element notes are in a loop of their own. */
  readonly elements?: GroupNode;
  readonly elementNote: string;
  readonly maxElements: number;
  readonly setStatus: string;
  readonly groupStatus: string;
}

/**
 * Reads the shape both sets have: after ST a group response; a loop per set of set response, loop of
 * segment notes with element notes, and set status; then a group status before SE.
 */
export function layoutOf(grammar: EffectiveGrammar): Layout {
  const missing = (what: string): never => {
    throw new SpurError('GRAMMAR_INVALID', `The acknowledgement grammar has no ${what}`, {
      details: { messageType: grammar.grammar.messageType },
    });
  };
  const record = (node: StructureNode | undefined, elements: number, what: string): string => {
    if (node?.record === undefined) return missing(what);
    const defined = grammar.records.get(node.record)?.fields?.length ?? 0;
    return defined < elements ? missing(`${what} with ${elements} elements`) : node.record;
  };
  const loop = (nodes: readonly StructureNode[], what: string): GroupNode =>
    nodes.find(isGroup) ?? missing(what);

  const siblings = around(grammar.grammar.structure ?? []) ?? missing('ST record');
  const from = siblings.findIndex((n) => n.record === 'ST') + 1;
  const to = siblings.findIndex((n) => n.record === 'SE');
  const body = to < 0 ? missing('SE record after ST') : siblings.slice(from, to);
  const sets = loop(body, 'loop of set responses');
  const notes = loop(sets.children, 'loop of segment notes');
  const inner = notes.children.find(isGroup);
  const elementNode = inner?.children[0] ?? notes.children[1];
  const max = (inner ?? elementNode)?.max ?? 1;
  return {
    groupResponse: record(body[0], 2, 'group response'),
    sets,
    setResponse: record(sets.children[0], 2, 'set response'),
    notes,
    segmentNote: record(notes.children[0], 4, 'segment note'),
    ...(inner === undefined ? {} : { elements: inner }),
    elementNote: record(elementNode, 3, 'element note'),
    maxElements: max,
    setStatus: record(sets.children.slice(1).at(-1), 2, 'set status'),
    groupStatus: record(body.slice(1).at(-1), 5, 'group status'),
  };
}

/** The nodes among which ST stands, also inside the loops of an envelope. */
function around(nodes: readonly StructureNode[]): readonly StructureNode[] | undefined {
  if (nodes.some((n) => n.record === 'ST')) return nodes;
  for (const node of nodes) {
    const found = isGroup(node) ? around(node.children) : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
}

type Value = string | readonly (string | undefined)[] | undefined;

/** A record by element position. A list fills a composite, or its first value a simple element. */
function put({ records }: EffectiveGrammar, rec: string, values: readonly Value[]): Node {
  const f: Record<string, FieldValue> = {};
  values.forEach((value, i) => {
    const field = records.get(rec)?.fields?.[i];
    const parts = typeof value === 'object' ? value : [value];
    if (field === undefined || parts[0] === undefined) return;
    if (field.composite === undefined) {
      f[field.id] = parts[0];
      return;
    }
    const subs = field.composite.flatMap(({ id }, n) => {
      const part = parts[n];
      return part === undefined ? [] : [[id, part] as const];
    });
    f[field.id] = Object.fromEntries(subs);
  });
  return { rec, f };
}

const codeOf = (codes: Partial<Record<Kind, string>>, { kind }: Issue): string | undefined =>
  kind && codes[kind];

export interface GroupAck {
  readonly type: '997' | '999';
  readonly group: FunctionalGroupInfo;
  readonly sets: readonly DocumentAck[];
  readonly status: AckStatus;
  /** Set for a file that failed as a whole: its errors in this group. */
  readonly failed?: readonly Issue[];
  /**
   * ST03 of a 999: the GS08 of the group it is written in (SPEC-Q-445). Written only when the
   * grammar's ST record declares a third element.
   */
  readonly convention?: string;
}

/** The 997 or 999 for one functional group (REQ-ACK-001). */
export function groupAckTree(ack: GroupAck, grammar: EffectiveGrammar): Node {
  const { type, group, sets, failed } = ack;
  const at = layoutOf(grammar);
  const header = group.header.fields;
  const node = (rec: string, ...values: Value[]): Node => put(grammar, rec, values);

  const segmentLoop = ({ tag, position, issue, elements }: SegmentNote): Node => {
    const code =
      issue === undefined ? ELEMENT_ERRORS : (codeOf(SEGMENT_CODES, issue) ?? ELEMENT_ERRORS);
    const notes = elements.slice(0, at.maxElements).map((e) => {
      const place = [String(e.element), e.component && String(e.component)] as const;
      const note = node(
        at.elementNote,
        [place[0], place[1] || undefined],
        undefined,
        elementCode(e.issue),
      );
      return at.elements === undefined ? note : { rec: at.elements.group, f: {}, c: [note] };
    });
    return {
      rec: at.notes.group,
      f: {},
      c: [node(at.segmentNote, tag, String(position), undefined, code), ...notes],
    };
  };
  const setLoop = ({ boundary, status, notes }: DocumentAck): Node => {
    const codes = new Set(notes.document.map((i) => codeOf(SET_CODES, i) ?? SEGMENTS_IN_ERROR));
    if (notes.segments.length > 0) codes.add(SEGMENTS_IN_ERROR);
    return {
      rec: at.sets.group,
      f: {},
      c: [
        node(at.setResponse, boundary.messageType, boundary.reference),
        ...notes.segments.slice(0, at.notes.max ?? 1).map(segmentLoop),
        node(at.setStatus, STATUS[status], ...[...codes].sort()),
      ],
    };
  };

  const accepted = sets.filter((s) => s.status !== 'rejected').length;
  const partly = ack.status === 'rejected' && accepted > 0;
  const groupCodes = new Set((failed ?? []).flatMap((i) => codeOf(GROUP_CODES, i) ?? []));
  const included = group.trailer && element(group.trailer.fields, 'GE01');
  return {
    rec: grammar.grammar.messageType,
    f: {},
    c: [
      node('ST', type, '0001', type === '999' ? ack.convention : undefined),
      node(
        at.groupResponse,
        element(header, 'GS01'),
        element(header, 'GS06'),
        element(header, 'GS08'),
      ),
      // Sets of a failed file were never read, so the group's status speaks for them.
      ...(failed === undefined ? sets : []).map(setLoop),
      node(
        at.groupStatus,
        partly ? 'P' : STATUS[ack.status],
        included ?? String(sets.length),
        String(sets.length),
        String(accepted),
        ...groupCodes,
      ),
      node('SE', '1', '0001'),
    ],
  };
}

function elementCode(issue: Issue): string {
  const code = codeOf(ELEMENT_CODES, issue);
  if (code !== undefined) return code;
  if (issue.kind !== 'field.badFormat') return INVALID_CHARACTER;
  // The catalogue's message names the format: a time has hours, a date does not.
  return /HH/.test(issue.message) ? '9' : '8';
}

/** TA1 is an envelope segment, not a transaction set, so no tenant grammar describes it. */
const TA1: GrammarDocument = {
  grammar: 1,
  editype: 'x12',
  messageType: 'TA1',
  version: 1,
  title: 'Interchange acknowledgement',
  syntax: {},
  structure: [{ record: 'TA1', min: 1, max: 1 }],
  records: {
    TA1: {
      fields: [
        { id: 'TA101', title: 'Interchange control number', type: 'AN', max: 9, req: true },
        { id: 'TA102', title: 'Interchange date', type: 'AN', max: 6, req: true },
        { id: 'TA103', title: 'Interchange time', type: 'AN', max: 4, req: true },
        { id: 'TA104', title: 'Status', type: 'AN', max: 1, req: true },
        { id: 'TA105', title: 'Error code', type: 'AN', max: 3, req: true },
      ],
    },
  },
};
export const TA1_GRAMMAR: EffectiveGrammar = loadGrammar(
  'x12/TA1@1',
  grammarSource([TA1]),
).compiled;

/** TA101 to TA103: the ISA element each copies, and the digits that element has. */
const TA1_COPIES = [
  ['TA101', 'ISA13', 9],
  ['TA102', 'ISA09', 6],
  ['TA103', 'ISA10', 4],
] as const;

/**
 * The first TA1 field whose value, copied from the inbound ISA, is not the digits of its ISA format
 * or holds one of `separators`, those the TA1 is written with. X12 has no release character, so such
 * a value cannot be written (R-13). SPEC-Q-446: then no TA1 is sent.
 */
export function unwritableTa1Field(
  { header }: InterchangeInfo,
  separators: readonly string[],
): string | undefined {
  for (const [field, id, digits] of TA1_COPIES) {
    const value = element(header.fields, id) ?? '';
    const format = new RegExp(`^[0-9]{${digits}}$`);
    if (!format.test(value) || separators.some((s) => value.includes(s))) return field;
  }
  return undefined;
}

/** The TA1 for one interchange. `failed` holds the envelope errors of a file that failed. */
export function interchangeAckTree(
  { header }: InterchangeInfo,
  failed: readonly Issue[] | undefined,
): Node {
  const { fields } = header;
  const [first] = (failed ?? []).filter(({ recordId }) => recordId === 'IEA');
  const code = (first && codeOf(INTERCHANGE_CODES, first)) ?? INVALID_STRUCTURE;
  const values = TA1_COPIES.map(([, id]) => element(fields, id));
  const status = failed === undefined ? ['A', NO_ERROR] : ['R', code];
  return { rec: 'TA1', f: {}, c: [put(TA1_GRAMMAR, 'TA1', [...values, ...status])] };
}
