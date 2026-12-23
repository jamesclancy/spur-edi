import { SpurError } from '@spur/domain';
import type { FieldValue, InterchangeInfo, Issue, Node } from '@spur/edi-core';
import type { EffectiveGrammar, GroupNode, StructureNode } from '@spur/grammar';
import type { AckStatus, DocumentAck, SegmentNote } from './results.ts';

/** Data element 0083, from UNSL of the D.96A release. */
const REJECTED = '4';
const ACKNOWLEDGED = '7';

type Kind = NonNullable<Issue['kind']>;

/** Data element 0085, from UNSL of the D.96A release. */
const ERROR_CODES: Partial<Record<Kind, string>> = {
  'field.missing': '13',
  'field.tooShort': '40',
  'field.tooLong': '39',
  'field.badType': '37',
  'field.tooManyDecimals': '12',
  'field.badFormat': '12',
  'field.badCode': '12',
  'field.tooManyRepeats': '16',
  'field.badShape': '16',
  'record.unknown': '15',
  'record.outOfOrder': '15',
  'record.missing': '13',
  'record.tooMany': '35',
  'group.missing': '13',
  'group.tooMany': '36',
  'envelope.referenceMismatch': '28',
  'envelope.countMismatch': '29',
};
const UNSPECIFIED = '18';
const SERVICE_SEGMENT = '4';

const codeOf = ({ kind }: Issue, other = UNSPECIFIED): string =>
  (kind && ERROR_CODES[kind]) ?? other;

const isMissing = ({ kind }: Issue): boolean =>
  kind === 'record.missing' || kind === 'group.missing';

export interface ContrlAck {
  readonly level: 'interchange' | 'message';
  readonly interchange: InterchangeInfo;
  readonly messages: readonly (DocumentAck & {
    /** UNH S009, by component id. */
    readonly identifier: Readonly<Record<string, string>>;
  })[];
  readonly status: AckStatus;
  /** Set for a file that failed as a whole: its errors in this interchange. */
  readonly failed?: readonly Issue[];
}

/**
 * The CONTRL for one interchange (REQ-ACK-001). SPEC-Q-276: point 4. Message level reports every
 * message; interchange level only the rejected ones, because action 7 acknowledges what is not
 * explicitly rejected.
 */
export function contrlTree(ack: ContrlAck, grammar: EffectiveGrammar): Node {
  const { level, interchange, messages, failed } = ack;
  const root = grammar.grammar.structure ?? [];
  for (const rec of ['UNH', 'UCI', 'UCM', 'UCS', 'UCD', 'UNT']) {
    if (!grammar.structureRecords.has(rec) || !grammar.records.has(rec)) throw cannot(grammar, rec);
  }
  const node = (rec: string, values: Record<string, FieldValue | undefined>): Node =>
    put(grammar, rec, values);

  const segment = (within: GroupNode, { position, issue, elements }: SegmentNote): Node => {
    // 0096 of a missing segment is the last one read before the place where it should be.
    const at = issue !== undefined && isMissing(issue) ? Math.max(1, position - 1) : position;
    const max = within.children.find((n) => n.record === 'UCD')?.max ?? 1;
    return {
      rec: within.group,
      f: {},
      c: [
        node('UCS', { '0096': String(at), '0085': issue && codeOf(issue) }),
        ...elements.slice(0, max).map((e) => {
          // 0098 counts the segment tag as position 1.
          const place: Record<string, string> = { '0098': String(e.element + 1) };
          if (e.component !== undefined) place['0104'] = String(e.component);
          return node('UCD', { '0085': codeOf(e.issue), S011: place });
        }),
      ],
    };
  };
  const reported =
    failed !== undefined
      ? []
      : messages.filter((m) => level === 'message' || m.status === 'rejected');
  const message = (within: GroupNode, m: ContrlAck['messages'][number]): Node => {
    const errors = groupOf(grammar, within.children, 'UCS');
    const [own] = m.notes.document;
    return {
      rec: within.group,
      f: {},
      c: [
        node('UCM', {
          '0062': m.boundary.reference,
          S009: m.identifier,
          '0083': m.status === 'rejected' ? REJECTED : ACKNOWLEDGED,
          '0085': own && codeOf(own),
          '0013': own?.recordId,
        }),
        ...m.notes.segments.slice(0, errors.max ?? 1).map((s) => segment(errors, s)),
      ],
    };
  };

  const body: Node[] = [];
  if (interchange.groups.length === 0) {
    const within = groupOf(grammar, root, 'UCM');
    body.push(...reported.slice(0, within.max ?? 1).map((m) => message(within, m)));
  } else {
    const outer = groupOf(grammar, root, 'UCF');
    const within = groupOf(grammar, outer.children, 'UCM');
    const byGroup = Map.groupBy(reported, (m) => m.boundary.group);
    interchange.groups.forEach(({ header }, index) => {
      const own = byGroup.get(index);
      if (own === undefined) return;
      const { '0048': reference, S006, S007 } = header.fields;
      const ucf = node('UCF', { '0048': reference, S006, S007, '0083': ACKNOWLEDGED });
      body.push({ rec: outer.group, f: {}, c: [ucf, ...own.map((m) => message(within, m))] });
    });
  }

  const { '0020': reference, S002, S003 } = interchange.header.fields;
  const [first] = failed ?? [];
  const all = messages.length > 0 && messages.every((m) => m.status === 'rejected');
  const uci = node('UCI', {
    '0020': reference,
    S002,
    S003,
    '0083': failed !== undefined || (all && level === 'interchange') ? REJECTED : ACKNOWLEDGED,
    '0085': failed && (first ? codeOf(first, SERVICE_SEGMENT) : UNSPECIFIED),
    '0013': first?.recordId,
  });
  const S009 = { '0065': 'CONTRL', '0052': 'D', '0054': '3', '0051': 'UN' };
  return {
    rec: grammar.grammar.messageType,
    f: {},
    c: [
      node('UNH', { '0062': '1', S009 }),
      uci,
      ...body,
      node('UNT', { '0074': '1', '0062': '1' }),
    ],
  };
}

/** The group a record starts: the shape comes from the grammar, not the group's name. */
function groupOf(
  grammar: EffectiveGrammar,
  nodes: readonly StructureNode[],
  trigger: string,
): GroupNode {
  const found = nodes.find((n) => n.children?.[0]?.record === trigger);
  if (found?.group === undefined) throw cannot(grammar, trigger);
  return found;
}

const cannot = ({ grammar }: EffectiveGrammar, record: string): SpurError =>
  new SpurError('GRAMMAR_INVALID', `The acknowledgement grammar has no place for ${record}`, {
    details: { messageType: grammar.messageType, record },
  });

/** A record with the values its grammar defines. */
function put(
  { records }: EffectiveGrammar,
  rec: string,
  values: Record<string, FieldValue | undefined>,
): Node {
  const f: Record<string, FieldValue> = {};
  for (const { id, composite } of records.get(rec)?.fields ?? []) {
    const value = values[id];
    if (value === undefined || value === '') continue;
    if (composite === undefined || typeof value === 'string' || Array.isArray(value)) {
      f[id] = value;
      continue;
    }
    const subs = composite.flatMap((s) => (value[s.id] ? [[s.id, value[s.id] as string]] : []));
    f[id] = Object.fromEntries(subs);
  }
  return { rec, f };
}
