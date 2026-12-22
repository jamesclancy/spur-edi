import ordersGolden from '../../../test-fixtures/edifact/orders-default/expected-tree.json' with {
  type: 'json',
};
import type { Doc, Editype, MapContext, Decimal as SdkDecimal } from '../../index.js';

// The SDK conformance suite (WP-203): table-driven cases, each a small mapping, an input tree
// and the expected result. Two drivers run every case: Node (drivers.ts, the runtime called
// directly) and the sandbox (a WP-202 session with the real prelude, in
// packages/script-runtime/test/conformance from WP-203 part 2). Their serialized results must be
// byte-identical (AC1).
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

/** The ORDERS D96A golden tree from packages/test-fixtures/edifact/orders-default. */
export const ORDERS_TREE = (ordersGolden as { documents: unknown[] }).documents[0] as {
  rec: string;
  f: Record<string, unknown>;
  c: unknown[];
};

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
