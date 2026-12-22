import { count, getField, type Node, select, selectOne } from '@spur/edi-core';
import { describe, expect, it } from 'vitest';
import {
  compileFields,
  createDoc,
  Decimal,
  docState,
  fieldText,
  parseDecimalText,
} from '../../src/runtime/index.ts';
import { ORDERS_TREE, PATH_EXAMPLES } from '../conformance/cases.ts';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const tree = (): Node => clone(ORDERS_TREE) as Node;
const errorOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected an error');
};

describe('WP-203 Doc and DocNode', () => {
  it('AC2 one, all, count and value equal the edi-core path engine on the ORDERS golden tree', () => {
    const root = tree();
    const doc = createDoc(root, 'edifact', 'ORDERS_D96A');
    for (const [path, field] of PATH_EXAMPLES) {
      const nodes = select(root, path);
      expect(doc.count(path), path).toBe(count(root, path));
      expect(doc.all(path).map((n) => [n.rec, n.get(field)])).toEqual(
        nodes.map((n) => [n.rec, getField(n, field)]),
      );
      const one = selectOne(root, path);
      expect(doc.one(path)?.rec ?? null, path).toBe(one?.rec ?? null);
      expect(doc.value(path, field), path).toBe(one === null ? null : getField(one, field));
    }
    // Relative paths from a node select among its children (Q-029).
    const sg = doc.all('SG25')[1];
    expect(sg?.one('QTY[C186.6063=21]')?.get('C186.6060')).toBe('12');
    expect(doc.one('SG25/LIN')?.one('QTY')).toBeNull();
  });

  it('AC5 decimal keeps the text of R and N values; set writes numbers and Decimals as text', () => {
    const doc = createDoc({ rec: 'X', f: {} }, 'json', 'X');
    const node = doc.add('a', { r: '-12.50', n: '00042', mark: '3,5', bad: '1e5' });
    expect(doc.decimal('a', 'r')?.toString()).toBe('-12.5');
    expect(doc.decimal('a', 'n')?.toString()).toBe('42');
    expect(doc.decimal('a', 'mark')?.toString()).toBe('3.5');
    expect(errorOf(() => doc.decimal('a', 'bad'))).toMatchObject({ code: 'MAPPING_ERROR' });
    // A decimal.js instance stands for the SDK's Decimal interface.
    node.set('sum', new Decimal('0.1').plus('0.2') as never).set('ignored', undefined as never);
    expect(node.get('sum')).toBe('0.3');
    expect(node.get('ignored')).toBeNull();
    expect(parseDecimalText('.5', 'p', 'f').toString()).toBe('0.5');
  });

  it('REQ-CON-005 fieldText writes plain decimal text and refuses what is not a value', () => {
    const Exp = Decimal.clone({ toExpPos: 2, toExpNeg: -2 });
    expect(new Exp('12345').toString()).toBe('1.2345e+4');
    expect(fieldText(new Exp('12345'), 'f')).toBe('12345');
    expect(fieldText(-0, 'f')).toBe('0');
    expect(fieldText(null, 'f')).toBeNull();
    expect(fieldText(undefined, 'f')).toBeUndefined();
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Decimal(Number.NaN),
      true,
      1n,
      {},
    ]) {
      expect(
        errorOf(() => fieldText(bad, 'f')),
        String(bad),
      ).toMatchObject({ code: 'MAPPING_ERROR' });
    }
  });

  it('section 10 paths and field addresses must be strings; invalid ones are MAPPING_ERROR', () => {
    const doc = createDoc(tree(), 'edifact', 'ORDERS_D96A');
    const node = doc.one('BGM');
    const calls: Array<() => unknown> = [
      () => doc.one({ steps: [] } as never),
      () => doc.all(1 as never),
      () => doc.value('BGM', null as never),
      () => node?.get({} as never),
      () => node?.set('a b', 'x'),
      () => doc.add('A[0]'),
      () => doc.add('A', 'fields' as never),
    ];
    for (const call of calls) expect(errorOf(call)).toMatchObject({ code: 'MAPPING_ERROR' });
    expect(errorOf(() => doc.require('BGM', '9999'))).toMatchObject({ code: 'FIELD_MISSING' });
    expect(docState(doc)?.messageType).toBe('ORDERS_D96A');
    expect(docState({})).toBeUndefined();
    expect(docState(null)).toBeUndefined();
    expect(Object.isFrozen(doc)).toBe(true);
    expect(Object.isFrozen(node)).toBe(true);
  });

  it('section 10 a bad Fields entry changes nothing: no node is created', () => {
    const doc = createDoc({ rec: 'X', f: {} }, 'json', 'X');
    expect(
      errorOf(() => doc.add('a/b', { ok: '1', bad: { deep: { x: '1' } } } as never)),
    ).toMatchObject({
      code: 'MAPPING_ERROR',
    });
    expect(doc.count('a')).toBe(0);
  });
});

describe('WP-203 Fields (Q-014, SPEC-Q-238)', () => {
  const apply = (fields: unknown, start: Node['f'] = {}) => {
    const node: Node = { rec: 'n', f: clone(start) };
    for (const write of compileFields(fields)) write(node);
    return node.f;
  };

  it('Q-014 scalars, composites, repeat lists and composite repeats', () => {
    expect(
      apply({ a: 'x', b: 2, c: new Decimal('1.50'), d: null, e: undefined }, { d: 'old' }),
    ).toEqual({
      a: 'x',
      b: '2',
      c: '1.5',
    });
    expect(apply({ C: { s: 'v', t: null, u: undefined } }, { C: { t: 'old' } })).toEqual({
      C: { s: 'v' },
    });
    expect(apply({ 'C[2]': { s: 'v' } })).toEqual({ 'C[2]': { s: 'v' } });
    expect(apply({ L: ['1', 2, null, undefined] }, { 'L[2]': 'stale' })).toEqual({
      L: ['1', '2', '', ''],
    });
    expect(
      apply({ L: [{ s: '1' }, { s: null }, { s: '3' }] }, { L: 'old', 'L[9]': { s: 'x' } }),
    ).toEqual({
      L: { s: '1' },
      'L[3]': { s: '3' },
    });
    expect(apply({ L: [] }, { L: ['a'], 'L[2]': { s: 'b' }, M: 'keep' })).toEqual({ M: 'keep' });
    expect(compileFields(undefined)).toEqual([]);
  });

  it('SPEC-Q-238 shapes the tree model cannot hold are MAPPING_ERROR before any write', () => {
    const bad: unknown[] = [
      null,
      [],
      'x',
      { a: true },
      { a: { b: { c: '1' } } },
      { a: { b: ['1'] } },
      { 'a.b': { c: '1' } },
      { 'a[2]': ['x'] },
      { 'a.b': ['x'] },
      { a: ['x', { s: '1' }] },
      { a: [['x']] },
      { a: [{ s: { t: '1' } }] },
      { a: [{ 'b c': '1' }] },
      { a: { 'b c': '1' } },
      { 'a b': '1' },
      JSON.parse('{"__proto__":"1"}'),
    ];
    for (const fields of bad) {
      expect(
        errorOf(() => compileFields(fields)),
        JSON.stringify(fields),
      ).toMatchObject({
        code: 'MAPPING_ERROR',
      });
    }
  });
});
