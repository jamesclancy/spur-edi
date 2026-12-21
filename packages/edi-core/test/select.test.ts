import { describe, expect, it } from 'vitest';
import { count, getField, parsePath, select, selectOne } from '../src/index.ts';
import { ordersTree } from './orders.ts';

const lin = (nodes: ReturnType<typeof select>) => nodes.map((n) => getField(n, '1082'));
const qty = (nodes: ReturnType<typeof select>) => nodes.map((n) => getField(n, 'C186.6060'));

describe('section-9 select (AC4, Q-029)', () => {
  const root = ordersTree();

  it('section-9 select BGM returns the top-level record', () => {
    expect(select(root, 'BGM').map((n) => n.rec)).toEqual(['BGM']);
  });

  it('section-9 select SG25/LIN walks group instances in document order', () => {
    expect(lin(select(root, 'SG25/LIN'))).toEqual(['10', '20', '10']);
    expect(count(root, 'SG25/LIN')).toBe(3);
  });

  it('section-9 select honours = filters on simple and composite fields', () => {
    expect(lin(select(root, 'SG25/LIN[1082=10]'))).toEqual(['10', '10']);
    expect(qty(select(root, 'SG25/QTY[C186.6063=21]'))).toEqual(['5', '7', '9']);
    expect(select(root, 'DTM[C507.2005=137]').map((n) => getField(n, 'C507.2380'))).toEqual([
      '20261221',
    ]);
  });

  it('section-9 select SG25/LIN[1082=10]/QTY[C186.6063=21] selects nothing: QTY is a sibling of LIN', () => {
    expect(select(root, 'SG25/LIN[1082=10]/QTY[C186.6063=21]')).toEqual([]);
  });

  it('section-9 select honours != filters', () => {
    expect(lin(select(root, 'SG25/LIN[1082!=10]'))).toEqual(['20']);
  });

  it('section-9 select: a filter on an absent field never matches, for = or !=', () => {
    expect(count(root, 'SG25/LIN[9999=x]')).toBe(0);
    expect(count(root, 'SG25/LIN[9999!=x]')).toBe(0);
    expect(count(root, 'SG25/LIN[C212.9999!=x]')).toBe(0);
    expect(count(root, 'SG25/LIN[1082.1!=x]')).toBe(0);
  });

  it('section-9 select [n] is 1-based and [last] picks the last, per parent', () => {
    expect(select(root, 'SG2[1]/NAD').map((n) => getField(n, '3035'))).toEqual(['BY']);
    expect(select(root, 'SG2[last]/NAD').map((n) => getField(n, '3035'))).toEqual(['SU']);
    expect(qty(select(root, 'SG25/QTY[1]'))).toEqual(['5', '7', '8']);
    expect(qty(select(root, 'SG25/QTY[last]'))).toEqual(['6', '7', '9']);
    expect(count(root, 'SG2[3]')).toBe(0);
    expect(count(root, 'SG2[last]/NAD[last]')).toBe(1);
  });

  it('section-9 select applies [n] after the step filters (LIN[1082=10][2])', () => {
    const tree = {
      rec: 'ORDERS',
      f: {},
      c: [
        { rec: 'LIN', f: { '1082': '10', '7140': 'a' } },
        { rec: 'LIN', f: { '1082': '20', '7140': 'b' } },
        { rec: 'LIN', f: { '1082': '10', '7140': 'c' } },
      ],
    };
    expect(select(tree, 'LIN[1082=10][2]').map((n) => getField(n, '7140'))).toEqual(['c']);
    expect(select(tree, 'LIN[1082=10][last]').map((n) => getField(n, '7140'))).toEqual(['c']);
    expect(select(tree, 'LIN[2]').map((n) => getField(n, '7140'))).toEqual(['b']);
  });

  it('section-9 select resolves relative paths from a node', () => {
    const third = select(root, 'SG25[3]')[0];
    expect(third).toBeDefined();
    if (third === undefined) return;
    expect(qty(select(third, 'QTY'))).toEqual(['8', '9']);
    expect(lin(select(third, 'LIN'))).toEqual(['10']);
    expect(select(third, 'SG25')).toEqual([]);
  });

  it('section-9 select accepts a parsed path and returns null from selectOne on no match', () => {
    expect(selectOne(root, parsePath('SG2/NAD'))?.f['3035']).toBe('BY');
    expect(selectOne(root, 'NOPE')).toBeNull();
    expect(select({ rec: 'X', f: {} }, 'A')).toEqual([]);
  });
});
