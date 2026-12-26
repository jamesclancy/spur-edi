// IDoc flat file lines for tests, built column by column from the section 9 table (provisional,
// Q-826), independently of the codec's own table.
import type { GrammarDocument } from '@spur/grammar';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';

const files = import.meta.glob('../../grammar-packs/samples/idoc/ZZDEMO01.sample.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const idocDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'yaml');

export const idocGrammar = (change?: (doc: GrammarDocument) => GrammarDocument) =>
  loadGrammar(
    'idoc/ZZDEMO01@1',
    grammarSource([change === undefined ? idocDoc : change(structuredClone(idocDoc))]),
  ).compiled;

function columns(width: number, values: readonly [number, string][]): string {
  const line = Array.from({ length: width }, () => ' ');
  for (const [start, text] of values) {
    let at = start - 1;
    for (const c of text) line[at++] = c;
  }
  return line.join('');
}

export interface Control {
  docnum: string;
  sndprn?: string;
  sndprt?: string;
  sndpor?: string;
  rcvprn?: string;
  rcvprt?: string;
  rcvpor?: string;
  mestyp?: string;
  idoctyp?: string;
  cimtyp?: string;
}

/** A control record, 464 characters. */
export const control = (c: Control): string =>
  columns(464, [
    [1, 'EDI_DC40'],
    [14, c.docnum.padStart(16, '0')],
    [45, c.rcvpor ?? 'SAPDEMO'],
    [55, c.rcvprt ?? 'LS'],
    [57, c.rcvprn ?? 'DEMORCV'],
    [179, c.sndpor ?? 'SPURPORT'],
    [189, c.sndprt ?? 'LS'],
    [191, c.sndprn ?? 'DEMOSND'],
    [418, c.mestyp ?? 'ZDEMO'],
    [424, c.idoctyp ?? 'ZZDEMO01'],
    [432, c.cimtyp ?? ''],
  ]);

const n = (value: number, width: number): string => String(value).padStart(width, '0');

/** A data record, 1055 characters. */
export const data = (
  docnum: string,
  segnum: number,
  segnam: string,
  psgnum: number,
  hlevel: number,
  sdata: string,
): string =>
  columns(1055, [
    [1, 'EDI_DD40'],
    [14, docnum.padStart(16, '0')],
    [30, n(segnum, 6)],
    [36, segnam],
    [46, n(psgnum, 6)],
    [52, n(hlevel, 2)],
    [56, sdata],
  ]);

export const head = (order = 'DEMO-1', date = '20261221') => `${order.padEnd(10)}${date}`;
export const item = (line: number, code: string, unit: string, qty: string) =>
  `${String(line).padEnd(6)}${code.padEnd(10)}${unit.padEnd(3)}${qty}`;

/** One canonical IDoc: a header, two lines, and a note under the first line. */
export function demoIdoc(docnum = '42', c: Partial<Control> = {}): string {
  return [
    control({ docnum, ...c }),
    data(docnum, 1, 'Z1HEAD', 0, 1, head()),
    data(docnum, 2, 'Z1ITEM', 0, 1, item(1, 'ACME-42', 'EA', '5')),
    data(docnum, 3, 'Z1NOTE', 2, 2, 'Handle with care'),
    data(docnum, 4, 'Z1ITEM', 0, 1, item(2, 'ACME-7', 'KG', '1.5')),
  ]
    .map((line) => `${line}\n`)
    .join('');
}
