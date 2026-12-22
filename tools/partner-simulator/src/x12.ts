// ASC X12 interchanges for the BigBox persona, written in this repo from the public X12 envelope
// structure (ISA/GS/ST and their trailers) and the persona description in section 17 (clean
// room, section 1). A partner's view only: build, check the envelope, sniff control numbers.

export interface X12Delimiters {
  element: string;
  component: string;
  segment: string;
}

export const DEFAULT_X12_DELIMITERS: X12Delimiters = { element: '*', component: '>', segment: '~' };

/** Functional identifier codes (GS01) for the transaction sets the personas use. */
export const FUNCTIONAL_ID: Readonly<Record<string, string>> = {
  '810': 'IN',
  '850': 'PO',
  '855': 'PR',
  '856': 'SH',
  '997': 'FA',
};

export type X12Segment = readonly [id: string, ...elements: string[]];

export interface X12Transaction {
  /** ST01, for example `850`. */
  type: string;
  /** ST02. */
  control: string;
  body: readonly X12Segment[];
}

export interface X12Interchange {
  delimiters?: X12Delimiters;
  sender: { qualifier: string; id: string };
  receiver: { qualifier: string; id: string };
  /** ISA09 date (YYMMDD) and ISA10 time (HHMM); GS04 uses the CCYYMMDD form. */
  date: string;
  time: string;
  /** ISA13, up to 9 digits; written zero-padded. */
  control: string;
  /** GS06. */
  groupControl: string;
  usage?: 'P' | 'T';
  transactions: readonly X12Transaction[];
}

const pad = (text: string, length: number): string => text.padEnd(length, ' ').slice(0, length);

/** Serialises one interchange with one functional group; trailer counts are computed. */
export function buildX12(ic: X12Interchange): string {
  const d = ic.delimiters ?? DEFAULT_X12_DELIMITERS;
  const first = ic.transactions[0];
  const functionalId = FUNCTIONAL_ID[first?.type ?? ''] ?? 'ZZ';
  const isa = [
    'ISA',
    '00',
    pad('', 10),
    '00',
    pad('', 10),
    pad(ic.sender.qualifier, 2),
    pad(ic.sender.id, 15),
    pad(ic.receiver.qualifier, 2),
    pad(ic.receiver.id, 15),
    ic.date,
    ic.time,
    'U',
    '00401',
    ic.control.padStart(9, '0'),
    '0',
    ic.usage ?? 'P',
    d.component,
  ].join(d.element);
  const segments: X12Segment[] = [
    [
      'GS',
      functionalId,
      ic.sender.id,
      ic.receiver.id,
      `20${ic.date}`,
      ic.time,
      ic.groupControl,
      'X',
      '004010',
    ],
  ];
  for (const t of ic.transactions) {
    segments.push(['ST', t.type, t.control], ...t.body, [
      'SE',
      String(t.body.length + 2),
      t.control,
    ]);
  }
  segments.push(['GE', String(ic.transactions.length), ic.groupControl]);
  segments.push(['IEA', '1', ic.control.padStart(9, '0')]);
  return isa + d.segment + segments.map((s) => s.join(d.element) + d.segment).join('');
}

export interface ParsedX12 {
  delimiters: X12Delimiters;
  segments: string[][];
}

/** Reads delimiters from the fixed-width ISA and splits segments; undefined when not X12. */
export function parseX12(text: string): ParsedX12 | undefined {
  const body = text.replace(/^\uFEFF/, '').trimStart();
  if (!body.startsWith('ISA') || body.length < 106) return;
  const delimiters = {
    element: body.charAt(3),
    component: body.charAt(104),
    segment: body.charAt(105),
  };
  const segments = body
    .split(delimiters.segment)
    .map((s) => s.replace(/^[\r\n]+/, ''))
    .filter((s) => s.length > 0)
    .map((s) => s.split(delimiters.element));
  return { delimiters, segments };
}

const at = (segment: readonly string[] | undefined, index: number): string =>
  (segment?.[index] ?? '').trim();

/**
 * Envelope problems (AC3, AC6): ISA and IEA control numbers, GS and GE group control numbers and
 * transaction counts, ST and SE control numbers and segment counts. Symptoms only, no content.
 */
export function x12ShapeProblems(text: string): string[] {
  const parsed = parseX12(text);
  if (parsed === undefined) return ['not an X12 interchange'];
  const { segments } = parsed;
  const problems: string[] = [];
  const isa = segments[0] as string[];
  if (isa.length !== 17) problems.push('ISA does not have 16 elements');
  const iea = segments[segments.length - 1];
  if (iea?.[0] !== 'IEA') return [...problems, 'missing IEA trailer'];
  if (at(iea, 2) !== at(isa, 13)) problems.push('IEA control number differs from ISA');
  let groups = 0;
  let group: { control: string; sets: number } | undefined;
  let set: { control: string; start: number } | undefined;
  for (let i = 1; i < segments.length - 1; i += 1) {
    const segment = segments[i] as string[];
    const id = segment[0];
    if (id === 'GS') {
      group = { control: at(segment, 6), sets: 0 };
      groups += 1;
    } else if (id === 'GE') {
      if (!group) problems.push('GE without GS');
      else {
        if (at(segment, 2) !== group.control) problems.push('GE control number differs from GS');
        if (at(segment, 1) !== String(group.sets)) problems.push('GE transaction count is wrong');
      }
      group = undefined;
    } else if (id === 'ST') {
      set = { control: at(segment, 2), start: i };
      if (group) group.sets += 1;
      else problems.push('ST outside a functional group');
    } else if (id === 'SE') {
      if (!set) problems.push('SE without ST');
      else {
        if (at(segment, 2) !== set.control) problems.push('SE control number differs from ST');
        if (at(segment, 1) !== String(i - set.start + 1))
          problems.push('SE segment count is wrong');
      }
      set = undefined;
    }
  }
  if (group || set) problems.push('unclosed group or transaction set');
  if (at(iea, 1) !== String(groups)) problems.push('IEA group count is wrong');
  return problems;
}

export interface X12Envelope {
  syntax: 'x12';
  control: string;
  sender: string;
  receiver: string;
  groups: { functionalId: string; control: string; sets: { type: string; control: string }[] }[];
  /** 997 AK1 (group acknowledged) with its AK2 set control numbers and AK9 status. */
  acknowledgements: {
    functionalId: string;
    groupControl: string;
    sets: string[];
    status: string;
  }[];
}

/** Envelope sniff: ISA parties and control number, GS groups, ST01 and ST02, 997 AK1 and AK2. */
export function sniffX12(text: string): X12Envelope | undefined {
  const parsed = parseX12(text);
  if (parsed === undefined) return;
  const isa = parsed.segments[0];
  const env: X12Envelope = {
    syntax: 'x12',
    control: at(isa, 13),
    sender: at(isa, 6),
    receiver: at(isa, 8),
    groups: [],
    acknowledgements: [],
  };
  for (const segment of parsed.segments) {
    const id = segment[0];
    if (id === 'GS')
      env.groups.push({ functionalId: at(segment, 1), control: at(segment, 6), sets: [] });
    else if (id === 'ST')
      env.groups.at(-1)?.sets.push({ type: at(segment, 1), control: at(segment, 2) });
    else if (id === 'AK1') {
      env.acknowledgements.push({
        functionalId: at(segment, 1),
        groupControl: at(segment, 2),
        sets: [],
        status: '',
      });
    } else if (id === 'AK2') env.acknowledgements.at(-1)?.sets.push(at(segment, 2));
    else if (id === 'AK9') {
      const ack = env.acknowledgements.at(-1);
      if (ack) ack.status = at(segment, 1);
    }
  }
  return env;
}
