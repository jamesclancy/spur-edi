import ordersGolden from '../../../test-fixtures/edifact/orders-default/expected-tree.json' with {
  type: 'json',
};
import schemalessNested from '../../../test-fixtures/json/schemaless-nested/expected-tree.json' with {
  type: 'json',
};
import schemalessTopArray from '../../../test-fixtures/json/schemaless-top-array/expected-tree.json' with {
  type: 'json',
};
import type { Doc, Editype, MapContext, Decimal as SdkDecimal } from '../../index.js';

// The SDK conformance suite (WP-203): table-driven cases, each a small mapping, an input tree
// and the expected result. Two drivers run every case: Node (drivers.ts, the runtime called
// directly) and the sandbox (packages/script-runtime/test/conformance, a WP-202 session with the
// real prelude). Their serialized results must be byte-identical (AC1).
//
// A case's `map` is sent to the sandbox as source text (`map.toString()`), so it may use only its
// parameters and built-ins: no imports and no variables from this module.

export interface CaseDocument {
  editype: Editype;
  messageType: string;
  tree: unknown;
}

export interface CaseMapping {
  from: { editype: Editype; messageType: string };
  to: { editype: Editype; messageType: string };
  // biome-ignore lint/suspicious/noConfusingVoidType: section 10 `map` return type
  map(inn: Doc, ctx: MapContext): void | Doc | Doc[];
}

/** What a driver returns: the `ScriptResult` members the SDK decides. */
export interface CaseResult {
  outcome:
    | { kind: 'ok' }
    | { kind: 'skip'; reason: string }
    | { kind: 'fail'; tenantCode: string; message: string }
    | { kind: 'error'; code: string; message: string };
  outputs: Array<CaseDocument & Record<string, unknown>>;
  emitted: Array<CaseDocument & Record<string, unknown>>;
  chained: Array<CaseDocument & Record<string, unknown>>;
  businessRef?: string;
}

export interface ConformanceCase {
  /** Test name; starts with the requirement or acceptance criterion it proves. */
  name: string;
  mapping: CaseMapping;
  document: CaseDocument;
  /** Expected result, compared with `toEqual` (byte identity between drivers is checked too). */
  expected: CaseResult;
}

const ORDERS = { editype: 'edifact', messageType: 'ORDERS_D96A' } as const;
const ACME = { editype: 'json', messageType: 'acme_order_v1' } as const;
const JSON_ANY = { editype: 'json', messageType: 'json' } as const;

/** The ORDERS D96A golden tree from packages/test-fixtures/edifact/orders-default. */
export const ORDERS_TREE = (ordersGolden as { documents: unknown[] }).documents[0] as {
  rec: string;
  f: Record<string, unknown>;
  c: unknown[];
};

export const SCHEMALESS_TREES = [schemalessNested, schemalessTopArray] as const;

/** The section 9 path examples with a field each reads (AC2). */
export const PATH_EXAMPLES = [
  ['BGM', '1004'],
  ['SG25/LIN', 'C212.7140'],
  ['SG25/LIN[1082=10]/QTY[C186.6063=21]', 'C186.6060'],
  ['DTM[C507.2005=137]', 'C507.2380'],
  ['SG2[last]/NAD', 'C082.3039'],
  ['SG25[2]/QTY[C186.6063=21]', 'C186.6060'],
  ['SG25[1]/QTY', 'C186.6060'],
] as const;

const orders = (tree: unknown = ORDERS_TREE): CaseDocument => ({ ...ORDERS, tree });
const ok = { kind: 'ok' } as const;
const none = { outputs: [], emitted: [], chained: [] };
const acmeTree = (c: unknown[]) => ({
  ...ACME,
  tree: c.length === 0 ? { rec: 'acme_order_v1', f: {} } : { rec: 'acme_order_v1', f: {}, c },
});

export const CASES: ConformanceCase[] = [
  {
    name: 'AC2 one, all, count and value follow the section 9 path examples',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const out = ctx.newDoc();
        const examples = [
          ['BGM', '1004'],
          ['SG25/LIN', 'C212.7140'],
          ['SG25/LIN[1082=10]/QTY[C186.6063=21]', 'C186.6060'],
          ['DTM[C507.2005=137]', 'C507.2380'],
          ['SG2[last]/NAD', 'C082.3039'],
          ['SG25[2]/QTY[C186.6063=21]', 'C186.6060'],
          ['SG25[1]/QTY', 'C186.6060'],
        ];
        for (const [path, field] of examples as Array<[string, string]>) {
          const one = inn.one(path);
          out.add('result', {
            count: inn.count(path),
            all: inn.all(path).map((n) => `${n.rec}=${n.get(field)}`),
            one: one === null ? null : one.rec,
            value: inn.value(path, field),
          });
        }
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          { rec: 'result', f: { count: '1', all: ['BGM=PO-7001'], one: 'BGM', value: 'PO-7001' } },
          {
            rec: 'result',
            f: {
              count: '2',
              all: ['LIN=ITEM-0001', 'LIN=ITEM-0002'],
              one: 'LIN',
              value: 'ITEM-0001',
            },
          },
          { rec: 'result', f: { count: '0' } },
          {
            rec: 'result',
            f: { count: '1', all: ['DTM=20261221'], one: 'DTM', value: '20261221' },
          },
          {
            rec: 'result',
            f: { count: '1', all: ['NAD=SUPPLIER0002'], one: 'NAD', value: 'SUPPLIER0002' },
          },
          { rec: 'result', f: { count: '1', all: ['QTY=12'], one: 'QTY', value: '12' } },
          { rec: 'result', f: { count: '1', all: ['QTY=48.5'], one: 'QTY', value: '48.5' } },
        ]),
      ],
    },
  },
  {
    name: 'AC3 require on an absent field gives FIELD_MISSING',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        ctx.setBusinessRef(inn.require('BGM', '1004'));
        inn.require('BGM', '9999');
        return ctx.newDoc();
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'FIELD_MISSING',
        message: 'SpurError: Field 9999 is missing at BGM',
      },
      ...none,
    },
  },
  {
    name: 'AC3 value gives null for an absent field, record or shape',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const out = ctx.newDoc();
        out.add('r', {
          field: String(inn.value('BGM', '9999')),
          record: String(inn.value('FTX', '4440')),
          composite: String(inn.value('BGM', 'C002')),
          decimal: String(inn.decimal('BGM', '9999')),
          one: String(inn.one('FTX')),
          all: inn.all('FTX').length,
        });
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          {
            rec: 'r',
            f: {
              field: 'null',
              record: 'null',
              composite: 'null',
              decimal: 'null',
              one: 'null',
              all: '0',
            },
          },
        ]),
      ],
    },
  },
  {
    name: 'AC4 add creates missing parents, set updates the first match or creates, remove counts',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        const out = ctx.newDoc();
        out.add('order/lines', { n: 1 });
        out.add('order/lines', { n: 2 });
        out.set('order/lines', { n: 'first' });
        out.set('order/header', { po: 'P' });
        out.set('order/header', { po: 'Q', date: '2026' });
        out.add('order/lines[3]', { n: 3 });
        out.add('order/tail').add('x/y', { z: 'deep' });
        const removed = out.remove('order/lines[n!=first]');
        out.add('counts', {
          removed,
          none: out.remove('nothing/here'),
          left: out.count('order/lines'),
        });
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          {
            rec: 'order',
            f: {},
            c: [
              { rec: 'lines', f: { n: 'first' } },
              { rec: 'header', f: { po: 'Q', date: '2026' } },
              { rec: 'tail', f: {}, c: [{ rec: 'x', f: {}, c: [{ rec: 'y', f: { z: 'deep' } }] }] },
            ],
          },
          { rec: 'counts', f: { removed: '2', none: '0', left: '1' } },
        ]),
      ],
    },
  },
  {
    name: 'AC5 decimal reads R and N text exactly and Decimal results are written as decimal text',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const out = ctx.newDoc();
        const qty = inn.decimal('SG25/LIN/QTY', 'C186.6060');
        if (qty === null) return ctx.fail('NO_QTY', 'missing');
        const D = qty.constructor as new (v: string | number) => SdkDecimal;
        const node = out.add('amounts', {
          qty: qty.toString(),
          r: String(inn.decimal('AMT', 'r')),
          n: String(inn.decimal('AMT', 'n')),
          comma: String(inn.decimal('AMT', 'comma')),
          neg: String(inn.decimal('AMT', 'neg')),
        });
        node.set('sum', new D('0.1').plus('0.2'));
        node.set('float', 0.1 + 0.2);
        node.set('big', 1e21);
        node.set('small', 1e-7);
        node.set('times', qty.times(2));
        node.set('big2', new D('123456789012345678901234567890.5').times(10));
        return out;
      },
    },
    document: orders({
      rec: 'ORDERS_D96A',
      f: {},
      c: [
        {
          rec: 'SG25',
          f: {},
          c: [{ rec: 'LIN', f: {}, c: [{ rec: 'QTY', f: { C186: { '6060': '48.5' } } }] }],
        },
        { rec: 'AMT', f: { r: '1234.567', n: '12345', comma: '7,25', neg: '-0.5' } },
      ],
    }),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          {
            rec: 'amounts',
            f: {
              qty: '48.5',
              r: '1234.567',
              n: '12345',
              comma: '7.25',
              neg: '-0.5',
              sum: '0.3',
              float: '0.30000000000000004',
              big: '1000000000000000000000',
              small: '0.0000001',
              times: '97',
              big2: '1234567890123456789012345678905',
            },
          },
        ]),
      ],
    },
  },
  {
    name: 'AC5 decimal on text that is not a number is MAPPING_ERROR',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn) {
        inn.decimal('BGM', '1004');
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'SpurError: Field 1004 at BGM is not a decimal number',
      },
      ...none,
    },
  },
  {
    name: 'AC6 map returning void gives no outputs; emit and chain keep their options',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const a = ctx.newDoc();
        a.add('header', { orderNumber: inn.require('BGM', '1004') });
        ctx.emit(a, { toPartner: 'ACME', businessRef: 'B-1', filenameHint: 'po.json' });
        ctx.emit(ctx.newDoc());
        const x = ctx.newDoc({ editype: 'xml', messageType: 'order_v2' });
        x.add('o', { id: '1' });
        ctx.chain(x, { alt: 'v2' });
        ctx.chain(ctx.newDoc());
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      outputs: [],
      emitted: [
        {
          ...acmeTree([{ rec: 'header', f: { orderNumber: 'PO-7001' } }]),
          toPartner: 'ACME',
          businessRef: 'B-1',
          filenameHint: 'po.json',
        },
        acmeTree([]),
      ],
      chained: [
        {
          editype: 'xml',
          messageType: 'order_v2',
          tree: { rec: 'order_v2', f: {}, c: [{ rec: 'o', f: { id: '1' } }] },
          alt: 'v2',
        },
        acmeTree([]),
      ],
    },
  },
  {
    name: 'AC6 map returning one Doc or Doc[] fills outputs in order',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const docs = ['a', 'b'].map((id) => {
          const d = ctx.newDoc();
          d.add('header', { id, po: inn.value('BGM', '1004') });
          return d;
        });
        ctx.setBusinessRef('REF');
        return inn.count('BGM') === 1 ? docs : docs[0];
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([{ rec: 'header', f: { id: 'a', po: 'PO-7001' } }]),
        acmeTree([{ rec: 'header', f: { id: 'b', po: 'PO-7001' } }]),
      ],
      businessRef: 'REF',
    },
  },
  {
    name: 'Q-770 an emitted document keeps the business reference set before its emit',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        ctx.emit(ctx.newDoc());
        ctx.setBusinessRef('PO-1');
        ctx.emit(ctx.newDoc());
        ctx.emit(ctx.newDoc());
        ctx.setBusinessRef('PO-2');
        ctx.emit(ctx.newDoc());
        ctx.emit(ctx.newDoc(), { businessRef: 'OWN' });
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      outputs: [],
      emitted: [
        acmeTree([]),
        { ...acmeTree([]), businessRef: 'PO-1' },
        { ...acmeTree([]), businessRef: 'PO-1' },
        { ...acmeTree([]), businessRef: 'PO-2' },
        { ...acmeTree([]), businessRef: 'OWN' },
      ],
      chained: [],
      businessRef: 'PO-2',
    },
  },
  {
    name: 'AC6 map returning the input Doc returns its tree',
    mapping: {
      from: ORDERS,
      to: ORDERS,
      map(inn) {
        return inn;
      },
    },
    document: orders({ rec: 'ORDERS_D96A', f: {}, c: [{ rec: 'BGM', f: { '1004': 'X' } }] }),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        { ...ORDERS, tree: { rec: 'ORDERS_D96A', f: {}, c: [{ rec: 'BGM', f: { '1004': 'X' } }] } },
      ],
    },
  },
  {
    name: 'AC7 skip ends the run with its reason and nothing after it runs',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        ctx.emit(ctx.newDoc());
        ctx.skip('not for us');
        ctx.setBusinessRef('after skip');
        return ctx.newDoc();
      },
    },
    document: orders(),
    expected: { outcome: { kind: 'skip', reason: 'not for us' }, ...none, emitted: [acmeTree([])] },
  },
  {
    name: 'AC7 fail ends the run with its code and message',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        for (const lin of inn.all('SG25/LIN')) {
          if (lin.get('1082') === '2')
            return ctx.fail('NO_ORDER_QTY', `line ${lin.get('1082')} rejected`);
        }
        return ctx.newDoc();
      },
    },
    document: orders(),
    expected: {
      outcome: { kind: 'fail', tenantCode: 'NO_ORDER_QTY', message: 'line 2 rejected' },
      ...none,
    },
  },
  {
    name: 'AC7 a caught skip or fail still ends the run; later SDK writes throw again',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        try {
          ctx.fail('FIRST', 'kept');
        } catch {
          // The script swallows the stop.
        }
        try {
          ctx.skip('ignored');
        } catch {
          // Still stopped.
        }
        try {
          ctx.emit(ctx.newDoc());
        } catch {
          // Writes after the stop throw.
        }
        return ctx.newDoc();
      },
    },
    document: orders(),
    expected: { outcome: { kind: 'fail', tenantCode: 'FIRST', message: 'kept' }, ...none },
  },
  {
    name: 'AC10 a schemaless JSON input with #types and #item is copied unchanged',
    mapping: {
      from: JSON_ANY,
      to: JSON_ANY,
      map(inn, ctx) {
        ctx.emit(inn);
        return inn;
      },
    },
    document: { ...JSON_ANY, tree: schemalessTopArray },
    expected: {
      outcome: ok,
      ...none,
      outputs: [{ ...JSON_ANY, tree: schemalessTopArray }],
      emitted: [{ ...JSON_ANY, tree: schemalessTopArray }],
    },
  },
  {
    name: 'AC10 schemaless fields read as strings and edits keep the reserved # members',
    mapping: {
      from: JSON_ANY,
      to: JSON_ANY,
      map(inn) {
        const geo = inn.one('customer/address/geo');
        if (geo !== null) geo.set('lat', geo.get('lat'));
        const items = inn.all('items');
        for (const item of items) item.set('sku', item.get('sku'));
        inn.one('customer/address')?.set('city', inn.value('customer/address', 'city'));
        return inn;
      },
    },
    document: { ...JSON_ANY, tree: schemalessNested },
    expected: { outcome: ok, ...none, outputs: [{ ...JSON_ANY, tree: schemalessNested }] },
  },
  {
    name: 'Q-014 nested Fields write composites, repeat lists and composite repeats',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        const out = ctx.newDoc();
        const header = out.set('header', {
          orderNumber: 'PO-1',
          buyer: { id: 'B-7', name: 'ACME', fax: undefined },
          tags: ['a', 2, null],
          parties: [{ id: 'P1' }, { id: 'P2', role: 'SU' }],
          skipped: undefined,
          'C507.2005': '137',
        });
        out.set('header', { buyer: { name: null }, tags: ['z'], parties: [{ id: 'P9' }] });
        header.set('C516[2].5025', '9').set('orderNumber', null);
        out.add('empty', { list: [] });
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          {
            rec: 'header',
            f: {
              buyer: { id: 'B-7' },
              tags: ['z'],
              parties: { id: 'P9' },
              C507: { '2005': '137' },
              'C516[2]': { '5025': '9' },
            },
          },
          { rec: 'empty', f: {} },
        ]),
      ],
    },
  },
  {
    name: 'Q-014 Fields nested deeper than the tree model holds are MAPPING_ERROR',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        ctx.newDoc().add('x', { a: { b: { c: '1' } } });
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'SpurError: Field a.b is nested too deeply',
      },
      ...none,
    },
  },
  {
    name: 'section 10 DocNode get, set, one, all, add and remove work relative to the node',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const out = ctx.newDoc();
        const lines = inn.all('SG25');
        for (const sg of lines) {
          const lin = sg.one('LIN');
          const line = out.add('lines').add('line', { item: lin?.get('C212.7140') });
          line.set('qty', sg.one('QTY')?.get('C186.6060') ?? null).set('note', null);
          line.add('sub/n', { rec: sg.rec, qtys: sg.all('QTY').length });
        }
        const first = out.one('lines/line');
        first?.one('sub')?.remove();
        first?.remove();
        first?.remove();
        // biome-ignore lint/suspicious/noSelfCompare: two lookups of one node give the same wrapper
        out.add('same', { identity: String(out.one('lines') === out.one('lines')) });
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          { rec: 'lines', f: {}, c: [] },
          {
            rec: 'lines',
            f: {},
            c: [
              {
                rec: 'line',
                f: { item: 'ITEM-0002', qty: '12' },
                c: [{ rec: 'sub', f: {}, c: [{ rec: 'n', f: { rec: 'SG25', qtys: '1' } }] }],
              },
            ],
          },
          { rec: 'same', f: { identity: 'true' } },
        ]),
      ],
    },
  },
  {
    name: 'section 10 the context core gives frozen route, partners and envelope',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        const out = ctx.newDoc();
        out.add('ctx', {
          route: ctx.route.code,
          from: ctx.partners.from.code,
          to: ctx.partners.to.name,
          attr: String(ctx.partners.from.attributes.tier),
          test: String(ctx.envelope.test),
          sender: ctx.envelope.sender?.value,
          frozen: [ctx, ctx.route, ctx.partners.from.attributes, ctx.envelope].every(
            Object.isFrozen,
          )
            ? 'yes'
            : 'no',
          editype: out.editype,
          type: out.messageType,
        });
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          {
            rec: 'ctx',
            f: {
              route: 'orders-in',
              from: 'ACME',
              to: 'Spur',
              attr: 'gold',
              test: 'true',
              sender: 'SENDER1',
              frozen: 'yes',
              editype: 'json',
              type: 'acme_order_v1',
            },
          },
        ]),
      ],
    },
  },
  {
    name: 'section 9 an invalid path is MAPPING_ERROR naming the column',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn) {
        inn.all('SG25//LIN');
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'SpurError: Invalid path at column 6: expected a record or group name',
      },
      ...none,
    },
  },
  {
    name: 'section 10 emitting a value that is not an SDK Doc is MAPPING_ERROR',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        ctx.emit({ editype: 'json', messageType: 'x' } as unknown as Doc);
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'SpurError: ctx.emit document must be a Doc from the SDK',
      },
      ...none,
    },
  },
  {
    name: 'WP-204 AC10 Q-231 fmt.date, fmt.decimal and fmt.pad give the decided results',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(inn, ctx) {
        const out = ctx.newDoc();
        const { date, decimal, pad } = ctx.fmt;
        out.add('date', {
          iso: date('20261222', 'CCYYMMDD', 'ISO'),
          none: String(date(null, 'CCYYMMDD', 'ISO')),
          field: date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
          time: date('202612221030', 'CCYYMMDDHHmm', 'ISO'),
          seconds: date('2026-12-22T10:30:15', 'ISO', 'CCYYMMDDHHmm[SS]'),
          noTime: date('2026-12-22', 'ISO', 'CCYYMMDD[HHmm]'),
          century: date('261222', 'YYMMDD', 'CCYY-MM-DD'),
          leap: date('20240229', 'CCYYMMDD', 'DD.MM.YY'),
        });
        out.add('decimal', {
          up: decimal('2.345', 2),
          none: String(decimal(null, 2)),
          comma: decimal('-2,345', 2),
          widen: decimal('1.5', 3),
          zero: decimal('-0.001', 2),
          whole: decimal('12.5', 0),
        });
        out.add('pad', {
          zeros: pad('7', 3, '0'),
          spaces: pad('7', 3),
          right: pad('ab', 4, '*', 'right'),
          long: pad('abcd', 2),
        });
        return out;
      },
    },
    document: orders(),
    expected: {
      outcome: ok,
      ...none,
      outputs: [
        acmeTree([
          {
            rec: 'date',
            f: {
              iso: '2026-12-22',
              none: 'null',
              field: '2026-12-21',
              time: '2026-12-22T10:30',
              seconds: '20261222103015',
              noTime: '20261222',
              century: '2026-12-22',
              leap: '29.02.24',
            },
          },
          {
            rec: 'decimal',
            f: {
              up: '2.35',
              none: 'null',
              comma: '-2.35',
              widen: '1.500',
              zero: '0.00',
              whole: '13',
            },
          },
          { rec: 'pad', f: { zeros: '007', spaces: '  7', right: 'ab**', long: 'abcd' } },
        ]),
      ],
    },
  },
  {
    name: 'WP-204 AC10 Q-231 fmt.date on a value that does not match from is MAPPING_ERROR',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        ctx.fmt.date('20250229', 'CCYYMMDD', 'ISO');
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'SpurError: fmt.date: the value is not a valid date in format "CCYYMMDD"',
      },
      ...none,
    },
  },
  {
    name: 'WP-204 AC10 Q-231 fmt.decimal on text that is not a number is MAPPING_ERROR',
    mapping: {
      from: ORDERS,
      to: ACME,
      map(_inn, ctx) {
        ctx.fmt.decimal('12.3.4', 2);
      },
    },
    document: orders(),
    expected: {
      outcome: {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'SpurError: fmt.decimal value is not a decimal number',
      },
      ...none,
    },
  },
];

/** The context data every case runs with. */
export const CASE_CONTEXT = {
  route: { code: 'orders-in' },
  partners: {
    from: { code: 'ACME', name: 'Acme', attributes: { tier: 'gold' } },
    to: { code: 'SPUR', name: 'Spur', attributes: {} },
  },
  envelope: { test: true, controlRef: 'IC0001', sender: { qualifier: 'ZZ', value: 'SENDER1' } },
};
