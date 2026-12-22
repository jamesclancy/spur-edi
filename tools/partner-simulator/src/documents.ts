// Sample documents for the personas, generated from templates with content that depends only on
// the seed (AC6). Every value is synthetic; nothing is copied from another translator.
import {
  buildEdifact,
  DEFAULT_SEPARATORS,
  type EdifactSegment,
  type EdifactSeparators,
} from './edifact.ts';
import type { SeededRandom } from './random.ts';
import { buildX12, type X12Segment } from './x12.ts';

export interface PartyId {
  id: string;
  qualifier: string;
}

export interface GeneratedDocument {
  name: string;
  text: string;
  /** The interchange control reference, or the order number for CSV. */
  ref: string;
}

export interface GeneratedEdifact extends GeneratedDocument {
  sender: string[];
  recipient: string[];
}

export interface GeneratedX12 extends GeneratedDocument {
  groupControl: string;
  setControl: string;
}

const BASE_DAY = Date.UTC(2026, 11, 1);

/** A date and time that depend only on the random source. */
function stamp(rng: SeededRandom): { ymd: string; hm: string } {
  const day = new Date(BASE_DAY + rng.int(0, 30) * 86_400_000);
  const ymd = day.toISOString().slice(0, 10).replaceAll('-', '');
  const hm = `${String(rng.int(0, 23)).padStart(2, '0')}${String(rng.int(0, 59)).padStart(2, '0')}`;
  return { ymd, hm };
}

const price = (rng: SeededRandom, decimal = '.'): string =>
  `${rng.int(1, 499)}${decimal}${String(rng.int(0, 99)).padStart(2, '0')}`;

export interface OrdersOptions {
  separators?: EdifactSeparators;
  /** Force the interchange reference (the Chaos Partner reuses one). */
  ref?: string;
  lines?: number;
  /** File name prefix. Default `orders`. */
  prefix?: string;
}

/** An ORDERS D96A interchange with one message from the partner to Spur. */
export function ordersD96a(
  rng: SeededRandom,
  from: PartyId,
  to: PartyId,
  options: OrdersOptions = {},
): GeneratedEdifact {
  const s = options.separators ?? DEFAULT_SEPARATORS;
  const { ymd, hm } = stamp(rng);
  const ref = options.ref ?? rng.digits(9);
  const order = `PO${rng.digits(8)}`;
  const lines = options.lines ?? rng.int(1, 5);
  const body: EdifactSegment[] = [
    ['BGM', '220', order, '9'],
    ['DTM', ['137', ymd, '102']],
    ['NAD', 'BY', [`40${rng.digits(11)}`, '', '9']],
    ['NAD', 'SU', [`40${rng.digits(11)}`, '', '9']],
    ['CUX', ['2', 'EUR', '9']],
  ];
  for (let line = 1; line <= lines; line += 1) {
    body.push(
      ['LIN', String(line), '', [`40${rng.digits(11)}`, 'EN']],
      ['QTY', ['21', String(rng.int(1, 500))]],
      ['PRI', ['AAA', price(rng, s.decimal)]],
    );
  }
  body.push(['UNS', 'S'], ['CNT', ['2', String(lines)]]);
  const sender = [from.id, from.qualifier];
  const recipient = [to.id, to.qualifier];
  const text = buildEdifact({
    separators: s,
    sender,
    recipient,
    prepared: [ymd.slice(2), hm],
    ref,
    messages: [{ ref: '1', type: ['ORDERS', 'D', '96A', 'UN'], body }],
  });
  return { name: `${options.prefix ?? 'orders'}-${ref}.edi`, text, ref, sender, recipient };
}

/** An INVOIC D96A interchange from Spur to the partner (test input for the RetailCo checker). */
export function invoicD96a(rng: SeededRandom, from: PartyId, to: PartyId): GeneratedEdifact {
  const { ymd, hm } = stamp(rng);
  const ref = rng.digits(9);
  const sender = [from.id, from.qualifier];
  const recipient = [to.id, to.qualifier];
  const text = buildEdifact({
    sender,
    recipient,
    prepared: [ymd.slice(2), hm],
    ref,
    messages: [
      {
        ref: '1',
        type: ['INVOIC', 'D', '96A', 'UN'],
        body: [
          ['BGM', '380', `INV${rng.digits(7)}`, '9'],
          ['DTM', ['137', ymd, '102']],
          ['UNS', 'S'],
          ['MOA', ['77', price(rng)]],
        ],
      },
    ],
  });
  return { name: `invoic-${ref}.edi`, text, ref, sender, recipient };
}

export interface X12Options {
  control?: string;
}

/** An X12 850 purchase order interchange from the partner to Spur. */
export function x12PurchaseOrder(
  rng: SeededRandom,
  from: PartyId,
  to: PartyId,
  options: X12Options = {},
): GeneratedX12 {
  return x12Document(rng, '850', from, to, options);
}

/** The bodies of the transaction sets the personas send or expect; synthetic values only. */
function x12Body(rng: SeededRandom, type: string, ymd: string, ack?: AckTarget): X12Segment[] {
  switch (type) {
    case '850': {
      const lines = rng.int(1, 5);
      const body: X12Segment[] = [
        ['BEG', '00', 'SA', `PO${rng.digits(8)}`, '', ymd],
        ['N1', 'ST', 'BIGBOX DC', '92', rng.digits(4)],
      ];
      for (let line = 1; line <= lines; line += 1) {
        body.push([
          'PO1',
          String(line),
          String(rng.int(1, 500)),
          'EA',
          price(rng),
          '',
          'VP',
          `SKU${rng.digits(6)}`,
        ]);
      }
      body.push(['CTT', String(lines)]);
      return body;
    }
    case '855':
      return [['BAK', '00', 'AC', `PO${rng.digits(8)}`, ymd]];
    case '856':
      return [
        ['BSN', '00', `SH${rng.digits(8)}`, ymd, '1200'],
        ['HL', '1', '', 'S'],
      ];
    case '810':
      return [
        ['BIG', ymd, `INV${rng.digits(7)}`, '', `PO${rng.digits(8)}`],
        ['TDS', String(rng.int(100, 99_999))],
      ];
    default:
      return [
        ['AK1', ack?.functionalId ?? 'PO', ack?.groupControl ?? '1'],
        ['AK2', ack?.setType ?? '850', ack?.setControl ?? '0001'],
        ['AK5', 'A'],
        ['AK9', 'A', '1', '1', '1'],
      ];
  }
}

export interface AckTarget {
  functionalId: string;
  groupControl: string;
  setType: string;
  setControl: string;
}

/** Any of the X12 sets above; a 997 acknowledges `ack`. */
export function x12Document(
  rng: SeededRandom,
  type: string,
  from: PartyId,
  to: PartyId,
  options: X12Options & { ack?: AckTarget } = {},
): GeneratedX12 {
  const { ymd, hm } = stamp(rng);
  const control = options.control ?? rng.digits(9);
  const groupControl = String(rng.int(1, 999_999));
  const setControl = String(rng.int(1, 9999)).padStart(4, '0');
  const text = buildX12({
    sender: from,
    receiver: to,
    date: ymd.slice(2),
    time: hm,
    control,
    groupControl,
    transactions: [{ type, control: setControl, body: x12Body(rng, type, ymd, options.ack) }],
  });
  return {
    name: `x12-${type}-${control}.x12`,
    text,
    ref: control.padStart(9, '0'),
    groupControl,
    setControl,
  };
}

/** The CSV header FlatFile Inc declares (section 17 persona, AC6). */
export const FLATFILE_HEADER = [
  'order_number',
  'order_date',
  'buyer_id',
  'item_sku',
  'quantity',
  'unit_price',
] as const;

/** A CSV order file: one order, one row per line item, CRLF line ends (RFC 4180). */
export function csvOrder(
  rng: SeededRandom,
  buyer: PartyId,
  header: readonly string[] = FLATFILE_HEADER,
): GeneratedDocument {
  const { ymd } = stamp(rng);
  const order = `FF${rng.digits(8)}`;
  const date = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`;
  const values: Record<string, () => string> = {
    order_number: () => order,
    order_date: () => date,
    buyer_id: () => buyer.id,
    item_sku: () => `SKU${rng.digits(6)}`,
    quantity: () => String(rng.int(1, 500)),
    unit_price: () => price(rng),
  };
  const rows = [header.join(',')];
  for (let line = rng.int(1, 5); line > 0; line -= 1) {
    rows.push(header.map((column) => values[column]?.() ?? '').join(','));
  }
  return { name: `order-${order}.csv`, text: `${rows.join('\r\n')}\r\n`, ref: order };
}

/** CSV shape problems (AC6): the declared header, then rows with the same column count. */
export function csvShapeProblems(text: string, header: readonly string[]): string[] {
  const rows = text.split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  const problems: string[] = [];
  if (rows[0] !== header.join(',')) problems.push('CSV header differs from the declared header');
  if (rows.length < 2) problems.push('CSV has no data rows');
  if (rows.slice(1).some((row) => row.split(',').length !== header.length)) {
    problems.push('CSV row has the wrong column count');
  }
  return problems;
}
