import { SpurError } from '@spur/domain';
import type { EdifactInterchangeInfo, FieldValue, Issue, Node } from '@spur/edi-core';
import type { EffectiveGrammar, GroupNode, StructureNode } from '@spur/grammar';
import type { DocumentAck, ElementNote, SegmentNote } from './results.ts';

// The CONTRL message of TRADE/WP.4/R.1186 (8 January 1996), version 2 release 2. Section numbers
// below are that document's.

/** The message identifier of a CONTRL (4.1, UNH). */
const IDENTIFIER = { '0065': 'CONTRL', '0052': '2', '0054': '2', '0051': 'UN' };


/** Data element 0083 (5.5). */
const REJECTED = '4';
const ACKNOWLEDGED = '7';

type Kind = NonNullable<Issue['kind']>;

// Data element 0085 (5.5), each code at a level where Annex B allows it. A kind without a precise
// code is reported as 18, unspecified error (1.3.3).
const UNSPECIFIED = '18';
/** 0085 30: functional groups and messages mixed at the same level of the interchange. */
const MIXED = '30';
const DATA_ELEMENT_CODES: Partial<Record<Kind, string>> = {
  'field.missing': '13',
  'field.tooShort': '40',
  'field.tooLong': '39',
  'field.badType': '37',
  'field.tooManyDecimals': '12',
  'field.badFormat': '12',
  'field.badCode': '12',
  'field.badShape': '16',
};
const SEGMENT_CODES: Partial<Record<Kind, string>> = {
  'record.unknown': '15',
  'record.outOfOrder': '15',
  'record.missing': '13',
  'group.missing': '13',
  'record.tooMany': '35',
  'group.tooMany': '36',
};
const ENVELOPE_CODES: Partial<Record<Kind, string>> = {
  'envelope.referenceMismatch': '28',
  'envelope.countMismatch': '29',
};

/** Annex C: the service segments 0013 may name in each segment. */
const SERVICE_TAGS = {
  UCI: new Set(['UNA', 'UNB', 'UNZ']),
  UCM: new Set(['UNH', 'UNT']),
} as const;

const codeOf = (codes: Partial<Record<Kind, string>>, { kind }: Issue): string =>
  (kind && codes[kind]) ?? UNSPECIFIED;

/**
 * A missing code list says nothing of the partner's data, and CONTRL reports only the syntax of the
 * subject interchange (1.3).
 */
const reportable = ({ kind }: Issue): boolean => kind !== 'codeList.missing';

/** A simple value, or a composite's components by id; empty ones are left out. */
type Value = string | Readonly<Record<string, string | undefined>> | undefined;
type Put = (rec: string, values: Readonly<Record<string, Value>>) => Node;

const isMissing = ({ kind }: Issue): boolean =>
  kind === 'record.missing' || kind === 'group.missing';

export interface ContrlMessage extends DocumentAck {
  /** UNH S009 of the message, by component id. */
  readonly identifier: Readonly<Record<string, string>>;
}

export interface ContrlAck {
  readonly level: 'interchange' | 'message';
  readonly interchange: EdifactInterchangeInfo;
  /** The messages of the interchange, without CONTRL messages (1.3.7). */
  readonly messages: readonly ContrlMessage[];
  /** Set for a file that failed as a whole: its errors in this interchange. */
  readonly failed?: readonly Issue[];
}

/**
 * An interchange whose messages are partly in functional groups and partly outside any: an error
 * of the interchange itself (0085 code 30), so the whole interchange is rejected.
 */
export const mixesGroupsAndMessages = ({ groups, documents }: EdifactInterchangeInfo): boolean =>
  groups.length > 0 && documents.some((d) => d.group === undefined);

/**
 * The CONTRL for one interchange (REQ-ACK-001). Message level reports every message. Interchange
 * level reports only the rejected ones, as action 7 in UCI acknowledges every message that no UCM
 * rejects (1.3.2), also when every message is rejected (Annex A example 11, Q-276 point 4). UCI
 * action 4 is only for an error of the interchange itself: a failed file, or functional groups
 * mixed with messages.
 */
export function contrlTree(ack: ContrlAck, grammar: EffectiveGrammar): Node {
  const { level, interchange, messages, failed } = ack;
  for (const rec of ['UNH', 'UCI', 'UCM', 'UCS', 'UCD', 'UNT']) {
    if (!grammar.structureRecords.has(rec) || !grammar.records.has(rec)) throw cannot(grammar, rec);
  }
  const node: Put = (rec, values) => put(grammar, rec, values);
  const { edifact } = interchange;

  // Mixing is named before any other error of the interchange, such as the UNZ count it upsets.
  const mixed = mixesGroupsAndMessages(interchange);
  const rejectAll = failed !== undefined || mixed;
  // Explicit reporting of a level requires that the levels above are acknowledged (1.3.2).
  const reported = rejectAll
    ? []
    : messages.filter((m) => level === 'message' || m.status === 'rejected');

  const segment = (within: GroupNode, { position, issue, elements }: SegmentNote): Node => {
    const max = within.children.find((n) => n.record === 'UCD')?.max ?? 1;
    const own = issue !== undefined && reportable(issue) ? issue : undefined;
    // 0096 of a missing segment is the last one processed before its place (5.4.3).
    const at = own !== undefined && isMissing(own) ? Math.max(1, position - 1) : position;
    return {
      rec: within.group,
      f: {},
      c: [
        node('UCS', { '0096': String(at), '0085': own && codeOf(SEGMENT_CODES, own) }),
        ...elements.slice(0, max).map((e) => dataElement(node, e)),
      ],
    };
  };
  const message = (within: GroupNode, m: ContrlMessage): Node => {
    const errors = groupOf(grammar, within.children, 'UCS');
    const notes = m.notes.segments.flatMap((s) => {
      const elements = s.elements.filter((e) => reportable(e.issue));
      const issue = s.issue !== undefined && reportable(s.issue) ? s.issue : undefined;
      return issue === undefined && elements.length === 0 ? [] : [{ ...s, elements }];
    });
    // UCM reports one error of its own (1.3.3): of UNH and UNT, or of the whole message.
    const [own] = m.notes.document.filter(reportable);
    const tag = own?.recordId;
    return {
      rec: within.group,
      f: {},
      c: [
        node('UCM', {
          '0062': m.boundary.reference,
          S009: m.identifier,
          '0083': m.status === 'rejected' ? REJECTED : ACKNOWLEDGED,
          '0085': own && codeOf(ENVELOPE_CODES, own),
          '0013': tag !== undefined && SERVICE_TAGS.UCM.has(tag) ? tag : undefined,
        }),
        ...notes.slice(0, errors.max ?? 1).map((s) => segment(errors, s)),
      ],
    };
  };

  const root = grammar.grammar.structure ?? [];
  const body: Node[] = [];
  if (interchange.groups.length === 0) {
    const within = groupOf(grammar, root, 'UCM');
    body.push(...reported.slice(0, within.max ?? 1).map((m) => message(within, m)));
  } else {
    // 1.3.1: with functional groups only segment group 3 is used.
    const outer = groupOf(grammar, root, 'UCF');
    const within = groupOf(grammar, outer.children, 'UCM');
    const byGroup = Map.groupBy(reported, (m) => m.boundary.group);
    edifact.groups.forEach(({ reference, sender, recipient }, index) => {
      const own = byGroup.get(index);
      if (own === undefined) return;
      const ucf = node('UCF', {
        '0048': reference,
        S006: sender && { '0040': sender.id, '0007': sender.qualifier },
        S007: recipient && { '0044': recipient.id, '0007': recipient.qualifier },
        '0083': ACKNOWLEDGED,
      });
      const messages = own.slice(0, within.max ?? 1).map((m) => message(within, m));
      body.push({ rec: outer.group, f: {}, c: [ucf, ...messages] });
    });
  }

  const [first] = (failed ?? []).filter(reportable);
  const tag = first?.recordId;
  const { reference, sender, recipient } = edifact;
  const uci = node('UCI', {
    '0020': reference,
    S002: { '0004': sender.id, '0007': sender.qualifier, '0008': sender.routing },
    S003: { '0010': recipient.id, '0007': recipient.qualifier, '0014': recipient.routing },
    '0083': rejectAll ? REJECTED : ACKNOWLEDGED,
    '0085': mixed
      ? MIXED
      : failed && (first === undefined ? UNSPECIFIED : codeOf(ENVELOPE_CODES, first)),
    '0013': !mixed && tag !== undefined && SERVICE_TAGS.UCI.has(tag) ? tag : undefined,
  });
  return {
    rec: grammar.grammar.messageType,
    f: {},
    c: [
      // The envelope step writes the reference, and the writer the segment count.
      node('UNH', { '0062': '1', S009: IDENTIFIER }),
      uci,
      ...body,
      node('UNT', { '0074': '1', '0062': '1' }),
    ],
  };
}

/** UCD: 0098 counts the segment tag as position 1 (5.4.3), the notes the first data element. */
function dataElement(node: Put, { element, component, issue }: ElementNote): Node {
  const place: Record<string, string> = { '0098': String(element + 1) };
  if (component !== undefined) place['0104'] = String(component);
  return node('UCD', { '0085': codeOf(DATA_ELEMENT_CODES, issue), S011: place });
}

/** The group a record starts: the shape comes from the grammar, not the group's name. */
function groupOf(
  grammar: EffectiveGrammar,
  nodes: readonly StructureNode[],
  trigger: string,
): GroupNode {
  const found = nodes.find((n) => n.children?.[0]?.record === trigger);
  if (found?.group === undefined) throw cannot(grammar, trigger);
  return found as GroupNode;
}

const cannot = ({ grammar }: EffectiveGrammar, record: string): SpurError =>
  new SpurError('GRAMMAR_INVALID', `The acknowledgement grammar has no place for ${record}`, {
    details: { messageType: grammar.messageType, record },
  });

/** A record with the values its grammar defines; empty values are left out. */
function put(
  { records }: EffectiveGrammar,
  rec: string,
  values: Readonly<Record<string, Value>>,
): Node {
  const f: Record<string, FieldValue> = {};
  for (const { id, composite } of records.get(rec)?.fields ?? []) {
    const value = values[id];
    if (value === undefined || value === '') continue;
    if (typeof value === 'string') {
      f[id] = value;
      continue;
    }
    const subs = (composite ?? []).flatMap((s) => {
      const part = value[s.id];
      return part === undefined || part === '' ? [] : [[s.id, part] as const];
    });
    if (subs.length > 0) f[id] = Object.fromEntries(subs);
  }
  return { rec, f };
}
