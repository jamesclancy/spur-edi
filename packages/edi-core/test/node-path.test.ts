import { describe, expect, it } from 'vitest';
import { nodePath, select } from '../src/index.ts';
import { ordersTree } from './orders.ts';

describe('REQ-GRM-004 node path (AC7)', () => {
  const root = ordersTree();

  it('REQ-GRM-004 nodePath renders SG25[3]/QTY[1] for the first QTY of the third SG25', () => {
    const qty = select(root, 'SG25[3]/QTY[1]')[0];
    expect(qty).toBeDefined();
    expect(nodePath(root, qty as never)).toBe('SG25[3]/QTY[1]');
  });

  it('REQ-GRM-004 nodePath counts positions among siblings with the same rec', () => {
    expect(nodePath(root, select(root, 'DTM[2]')[0] as never)).toBe('DTM[2]');
    expect(nodePath(root, select(root, 'SG2[2]/NAD')[0] as never)).toBe('SG2[2]/NAD[1]');
    expect(nodePath(root, select(root, 'UNS')[0] as never)).toBe('UNS[1]');
  });

  it('REQ-GRM-004 nodePath is empty for the root and null for a foreign node', () => {
    expect(nodePath(root, root)).toBe('');
    expect(nodePath(root, { rec: 'BGM', f: {} })).toBeNull();
  });

  it('REQ-GRM-004 nodePath handles very deep trees without recursion', () => {
    const deep = { rec: 'ROOT', f: {}, c: [] as never[] };
    let cursor: { rec: string; f: object; c?: unknown[] } = deep;
    for (let i = 0; i < 20_000; i += 1) {
      const child = { rec: 'G', f: {}, c: [] };
      (cursor.c as unknown[]).push(child);
      cursor = child;
    }
    const path = nodePath(deep, cursor as never);
    expect(path?.split('/').length).toBe(20_000);
  });
});
