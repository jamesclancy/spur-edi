import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { addPath, count, getField, type Node, removePath, select, setPath } from '../src/index.ts';
import { ordersTree } from './orders.ts';

const empty = (): Node => ({ rec: 'ORDERS', f: {} });

describe('section-10 add (AC6)', () => {
  it("section-10 add addPath('SG25/LIN') creates the missing group node and the record", () => {
    const root = empty();
    const lin = addPath(root, 'SG25/LIN', { '1082': '1' });
    expect(root).toEqual({
      rec: 'ORDERS',
      f: {},
      c: [{ rec: 'SG25', f: {}, c: [{ rec: 'LIN', f: { '1082': '1' } }] }],
    });
    expect(select(root, 'SG25/LIN')[0]).toBe(lin);
  });

  it('section-10 add reuses the first existing parent and always creates the last step', () => {
    const root = empty();
    addPath(root, 'SG25/LIN');
    addPath(root, 'SG25/LIN');
    expect(count(root, 'SG25')).toBe(1);
    expect(count(root, 'SG25/LIN')).toBe(2);
  });

  it('section-10 add follows parent filters and index, creating the parent with = filter fields', () => {
    const root = ordersTree();
    addPath(root, 'SG2[last]/NAD', { '3035': 'DP' });
    expect(select(root, 'SG2[2]/NAD').map((n) => getField(n, '3035'))).toEqual(['SU', 'DP']);
    const qty = addPath(root, 'SG25[LIN.x=y]/QTY');
    expect(qty.rec).toBe('QTY');
    const created = addPath(root, 'DTM[C507.2005=171]', { 'C507.2380': '20270101' });
    expect(created.f).toEqual({ C507: { '2005': '171', '2380': '20270101' } });
    const sg = addPath(empty(), 'SG25[1082=5]/LIN');
    expect(sg.rec).toBe('LIN');
  });

  it('section-10 add inserts after the last sibling with the same rec', () => {
    const root = ordersTree();
    const dtm = addPath(root, 'DTM', { 'C507.2005': '4' });
    expect(root.c?.map((n) => n.rec).slice(0, 5)).toEqual(['BGM', 'DTM', 'DTM', 'DTM', 'SG2']);
    expect(root.c?.[3]).toBe(dtm);
    const unknown = addPath(root, 'UNT');
    expect(root.c?.at(-1)).toBe(unknown);
  });

  it('section-10 add creates the next index and rejects any other', () => {
    const root = empty();
    addPath(root, 'LIN[1]');
    addPath(root, 'LIN[2]');
    addPath(root, 'SG2[1]/NAD');
    expect(count(root, 'LIN')).toBe(2);
    expect(count(root, 'SG2/NAD')).toBe(1);
    expect(() => addPath(root, 'LIN[5]')).toThrow(
      expect.objectContaining({
        code: 'MAPPING_ERROR',
        details: { step: 1, index: 5, nextIndex: 3 },
      }),
    );
    expect(() => addPath(root, 'SG3[2]/NAD')).toThrow(SpurError);
    addPath(root, 'LIN[last]');
    expect(count(root, 'LIN')).toBe(3);
  });

  it('section-10 add rejects filters a new node cannot satisfy', () => {
    const root = empty();
    expect(() => addPath(root, 'LIN[1082!=10]')).toThrow(/filters cannot be satisfied/);
    expect(() => addPath(root, 'LIN[1082=1][1082=2]')).toThrow(SpurError);
    expect(root.c ?? []).toEqual([]);
    const ok = addPath(root, 'LIN[1082=1][1082!=2]');
    expect(ok.f).toEqual({ '1082': '1' });
  });
});

describe('section-10 set (AC6)', () => {
  it('section-10 set updates the first match when one exists', () => {
    const root = ordersTree();
    const before = count(root, 'SG25/LIN');
    const node = setPath(root, 'SG25/LIN[1082=10]', { 'C212.7140': 'NEW', '1082': '11' });
    expect(count(root, 'SG25/LIN')).toBe(before);
    expect(node).toBe(select(root, 'SG25[1]/LIN')[0]);
    expect(node.f).toEqual({ '1082': '11', C212: { '7140': 'NEW', '7143': 'EN' } });
  });

  it('section-10 set creates the node when no match exists', () => {
    const root = ordersTree();
    const node = setPath(root, 'SG25/LIN[1082=30]', { 'C212.7140': 'X' });
    expect(node.f).toEqual({ '1082': '30', C212: { '7140': 'X' } });
    expect(select(root, 'SG25[1]/LIN[1082=30]')).toEqual([node]);
  });
});

describe('section-10 remove (AC6)', () => {
  it('section-10 remove returns the number of removed nodes', () => {
    const root = ordersTree();
    expect(removePath(root, 'SG25/QTY[C186.6063=21]')).toBe(3);
    expect(count(root, 'SG25/QTY')).toBe(2);
    expect(removePath(root, 'SG25[LIN.1082=nope]')).toBe(0);
    expect(removePath(root, 'DTM')).toBe(2);
    expect(removePath(root, 'SG25[last]')).toBe(1);
    expect(select(root, 'SG25/LIN').map((n) => getField(n, '1082'))).toEqual(['10', '20']);
  });
});
