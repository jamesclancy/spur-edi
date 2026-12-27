// WP-703b: file groups of TRADACOMS documents, their roles and their order (Q-895 option A points
// 1, 2 and 6). Message types are invented (Q-740).
import { describe, expect, it } from 'vitest';
import { fileGroups, orderFile } from '../../src/envelope/files.ts';

const FILE = { header: 'WIDHDR_1', trailers: ['WIDVAT_1', 'WIDTLR_1'] };
const order = (types: string[], file?: typeof FILE | { header?: string; trailers?: string[] }) =>
  orderFile(
    types.map((messageType, index) => ({ messageType, index })),
    (m) => m.messageType,
    file,
  );

describe('WP-703b file groups (Q-895)', () => {
  it('Q-895 WP-703b fileGroups splits by key and keeps the first-seen order', () => {
    const groups = fileGroups(['a1', 'b1', 'a2', 'c1', 'b2'], (s) => s[0] ?? '');
    expect(groups.map((g) => g.items)).toEqual([['a1', 'a2'], ['b1', 'b2'], ['c1']]);
    expect(groups.map((g) => g.key)).toEqual(['a', 'b', 'c']);
  });

  it('Q-895 WP-703b AC2 header, details in output index order, then trailers in the profile order', () => {
    const result = order(['WIDTLR_1', 'WIDGET_1', 'WIDVAT_1', 'WIDGET_1', 'WIDHDR_1'], FILE);
    expect(result.problem).toBeUndefined();
    expect(result.members.map((m) => [m.item.messageType, m.index, m.role, m.order])).toEqual([
      ['WIDHDR_1', 4, 'header', 0],
      ['WIDGET_1', 1, 'detail', 1],
      ['WIDGET_1', 3, 'detail', 2],
      ['WIDVAT_1', 2, 'trailer', 3],
      ['WIDTLR_1', 0, 'trailer', 4],
    ]);
  });

  it('Q-895 WP-703b AC8 without a file setting the group keeps output order with no role check', () => {
    const result = order(['WIDTLR_1', 'WIDHDR_1', 'WIDHDR_1']);
    expect(result.problem).toBeUndefined();
    expect(result.members.map((m) => [m.item.messageType, m.role])).toEqual([
      ['WIDTLR_1', 'detail'],
      ['WIDHDR_1', 'detail'],
      ['WIDHDR_1', 'detail'],
    ]);
  });

  it('Q-895 WP-703b AC7 a missing or second header, or a missing or repeated trailer, is a problem naming the type', () => {
    const tlr = { header: 'WIDHDR_1', trailers: ['WIDTLR_1'] };
    expect(order(['WIDHDR_1', 'WIDGET_1'], tlr).problem).toEqual({
      messageType: 'WIDTLR_1',
      problem: 'missing',
    });
    expect(order(['WIDGET_1', 'WIDTLR_1'], tlr).problem).toEqual({
      messageType: 'WIDHDR_1',
      problem: 'missing',
    });
    expect(order(['WIDHDR_1', 'WIDHDR_1', 'WIDTLR_1'], tlr).problem).toEqual({
      messageType: 'WIDHDR_1',
      problem: 'repeated',
    });
    expect(order(['WIDHDR_1', 'WIDTLR_1', 'WIDTLR_1'], tlr).problem).toEqual({
      messageType: 'WIDTLR_1',
      problem: 'repeated',
    });
    // Trailers only: no header is required.
    expect(order(['WIDGET_1', 'WIDTLR_1'], { trailers: ['WIDTLR_1'] }).problem).toBeUndefined();
  });
});
