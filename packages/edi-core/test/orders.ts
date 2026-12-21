import type { Node } from '../src/index.ts';

/** A hand-built ORDERS-shaped tree with group nodes per Q-029. */
export function ordersTree(): Node {
  const line = (n: string, qtys: Array<[string, string]>): Node => ({
    rec: 'SG25',
    f: {},
    c: [
      { rec: 'LIN', f: { '1082': n, C212: { '7140': `ITEM-${n}`, '7143': 'EN' } } },
      ...qtys.map(([q, v]): Node => ({ rec: 'QTY', f: { C186: { '6063': q, '6060': v } } })),
    ],
  });
  return {
    rec: 'ORDERS',
    f: {},
    c: [
      { rec: 'BGM', f: { C002: { '1001': '220' }, '1004': 'PO-1', '1225': '9' } },
      { rec: 'DTM', f: { C507: { '2005': '137', '2380': '20261221', '2379': '102' } } },
      { rec: 'DTM', f: { C507: { '2005': '2', '2380': '20261231', '2379': '102' } } },
      { rec: 'SG2', f: {}, c: [{ rec: 'NAD', f: { '3035': 'BY' } }] },
      { rec: 'SG2', f: {}, c: [{ rec: 'NAD', f: { '3035': 'SU' } }] },
      line('10', [
        ['21', '5'],
        ['1', '6'],
      ]),
      line('20', [['21', '7']]),
      line('10', [
        ['1', '8'],
        ['21', '9'],
      ]),
      { rec: 'UNS', f: { '0081': 'S' } },
    ],
  };
}
