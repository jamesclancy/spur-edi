import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { cloneTree, fieldValueEquals, type Node, parseTree, treeEquals } from '../src/index.ts';
import { ordersTree } from './orders.ts';

describe('REQ-CON-003 parseTree (AC8)', () => {
  it('REQ-CON-003 parseTree accepts a valid tree', () => {
    const tree = ordersTree();
    expect(parseTree(JSON.parse(JSON.stringify(tree)))).toEqual(tree);
  });

  it.each<[string, unknown, string]>([
    ['missing rec', { f: {} }, '$.rec'],
    ['empty rec', { rec: '', f: {} }, '$.rec'],
    ['non-object f (string)', { rec: 'A', f: 'x' }, '$.f'],
    ['non-object f (array)', { rec: 'A', f: ['x'] }, '$.f'],
    ['non-object f (null)', { rec: 'A', f: null }, '$.f'],
    ['number field value', { rec: 'A', f: { '1004': 1 } }, '$.f.1004'],
    ['null field value', { rec: 'A', f: { '1004': null } }, '$.f.1004'],
    ['nested composite', { rec: 'A', f: { C: { x: { y: 'z' } } } }, '$.f.C'],
    ['list of composites', { rec: 'A', f: { C: [{ x: 'y' }] } }, '$.f.C'],
    ['bad child', { rec: 'A', f: {}, c: [{ rec: 'B', f: {} }, { rec: 'C' }] }, '$.c[1].f'],
    ['non-array c', { rec: 'A', f: {}, c: {} }, '$.c'],
    ['unknown key', { rec: 'A', f: {}, x: 1 }, '$'],
    ['not an object', 'tree', '$'],
  ])('REQ-CON-003 parseTree rejects %s', (_label, json, at) => {
    let caught: unknown;
    try {
      parseTree(json);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SpurError);
    const error = caught as SpurError;
    expect(error.code).toBe('MAPPING_ERROR');
    expect(error.message).toContain(`at ${at}`);
  });

  it('REQ-CON-003 parseTree takes another error code and never echoes values', () => {
    expect(() => parseTree({ rec: 'A', f: { x: 12345 } }, { code: 'SERIALIZE_INVALID' })).toThrow(
      expect.objectContaining({ code: 'SERIALIZE_INVALID' }),
    );
    expect(() => parseTree({ rec: 'A', f: { x: 12345 } })).not.toThrow(/12345/);
  });
});

describe('section-9 tree helpers', () => {
  it('section-9 cloneTree makes an equal, independent deep copy', () => {
    const tree = ordersTree();
    const copy = cloneTree(tree);
    expect(copy).toEqual(tree);
    expect(treeEquals(copy, tree)).toBe(true);
    ((copy.c ?? [])[0] as Node).f['1004'] = 'changed';
    (((copy.c ?? [])[1] as Node).f.C507 as Record<string, string>)['2005'] = 'x';
    const lists: Node = { rec: 'A', f: { r: ['1', '2'] } };
    const listCopy = cloneTree(lists);
    (listCopy.f.r as string[]).push('3');
    expect(lists.f.r).toEqual(['1', '2']);
    expect(treeEquals(copy, tree)).toBe(false);
    expect(tree).toEqual(ordersTree());
  });

  it('section-9 treeEquals ignores field key order and treats a missing c as empty', () => {
    expect(
      treeEquals({ rec: 'A', f: { a: '1', b: '2' } }, { rec: 'A', f: { b: '2', a: '1' } }),
    ).toBe(true);
    expect(treeEquals({ rec: 'A', f: {} }, { rec: 'A', f: {}, c: [] })).toBe(true);
    expect(treeEquals({ rec: 'A', f: {} }, { rec: 'B', f: {} })).toBe(false);
    expect(treeEquals({ rec: 'A', f: { a: '1' } }, { rec: 'A', f: { b: '1' } })).toBe(false);
    expect(treeEquals({ rec: 'A', f: { a: '1' } }, { rec: 'A', f: { a: '1', b: '1' } })).toBe(
      false,
    );
    expect(
      treeEquals({ rec: 'A', f: {}, c: [{ rec: 'B', f: {} }] }, { rec: 'A', f: {}, c: [] }),
    ).toBe(false);
    expect(
      treeEquals(
        { rec: 'A', f: {}, c: [{ rec: 'B', f: { x: '1' } }] },
        { rec: 'A', f: {}, c: [{ rec: 'B', f: { x: '2' } }] },
      ),
    ).toBe(false);
  });

  it.each<[unknown, unknown, boolean]>([
    ['a', 'a', true],
    ['a', 'b', false],
    ['a', ['a'], false],
    [['a', 'b'], ['a', 'b'], true],
    [['a', 'b'], ['b', 'a'], false],
    [['a'], ['a', 'b'], false],
    [['a'], { 0: 'a' }, false],
    [{ x: '1', y: '2' }, { y: '2', x: '1' }, true],
    [{ x: '1' }, { x: '2' }, false],
  ])('section-9 fieldValueEquals(%j, %j) is %s', (a, b, expected) => {
    expect(fieldValueEquals(a as never, b as never)).toBe(expected);
    expect(fieldValueEquals(b as never, a as never)).toBe(expected);
  });
});
