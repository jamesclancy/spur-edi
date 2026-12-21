import { describe, expect, it } from 'vitest';
import { buildTree, type Issue, TreeBuilder } from '../src/index.ts';
import { numbered, orderLines, ordersGrammar } from './grammar.ts';

const VALID = [
  'UNH',
  'BGM',
  'DTM',
  'NAD',
  'LOC',
  'NAD',
  'LIN',
  'QTY',
  'QTY',
  'LIN',
  'LIN',
  'QTY',
  'UNS',
  'UNT',
];

const build = (ids: readonly string[], grammar = ordersGrammar()) =>
  buildTree(grammar, numbered(ids));

const only = (issues: readonly Issue[]): Issue => {
  expect(issues).toHaveLength(1);
  return issues[0] as Issue;
};

describe('TreeBuilder (AC6)', () => {
  it('REQ-GRM-004 Q-029 builds the expected tree for a valid ORDERS stream', () => {
    const { tree, issues } = build(VALID);
    expect(issues).toEqual([]);
    const shape = (n: typeof tree): unknown => (n.c ? { [n.rec]: n.c.map(shape) } : n.rec);
    expect(shape(tree)).toEqual({
      ORDERS_D96A: [
        'UNH',
        'BGM',
        'DTM',
        { SG2: ['NAD', 'LOC'] },
        { SG2: ['NAD'] },
        { SG25: ['LIN', 'QTY', 'QTY'] },
        { SG25: ['LIN'] },
        { SG25: ['LIN', 'QTY'] },
        'UNS',
        'UNT',
      ],
    });
    expect(tree.c?.[5]?.f).toEqual({});
  });

  it('REQ-GRM-004 keeps the token fields on record nodes', () => {
    const { tree } = buildTree(ordersGrammar(), orderLines(1));
    expect(tree.c?.[1]).toEqual({ rec: 'BGM', f: { '1004': 'PO-1' } });
  });

  it('REQ-GRM-004 reports a missing mandatory record with its location', () => {
    const { issues } = build(VALID.filter((id) => id !== 'BGM'));
    expect(only(issues)).toEqual({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      kind: 'record.missing',
      recordId: 'BGM',
      nodePath: 'BGM[1]',
      segment: 2,
      offset: 20,
      message: 'Mandatory record BGM occurs 0 times, at least 1 required',
    });
  });

  it('REQ-GRM-004 reports missing mandatory records at the end of input', () => {
    const { issues } = build(['UNH', 'BGM', 'DTM']);
    expect(issues.map((i) => [i.recordId, i.nodePath, i.segment])).toEqual([
      ['UNS', 'UNS[1]', 3],
      ['UNT', 'UNT[1]', 3],
    ]);
  });

  it('REQ-GRM-004 reports missing mandatory groups and records in empty input', () => {
    const grammar = ordersGrammar({
      structure: [
        { record: 'UNH', min: 1 },
        {
          group: 'SG2',
          min: 1,
          children: [
            { record: 'NAD', min: 1 },
            { record: 'LOC', min: 1 },
          ],
        },
      ],
    });
    expect(buildTree(grammar, []).issues).toEqual([
      expect.objectContaining({ recordId: 'UNH', nodePath: 'UNH[1]' }),
      expect.objectContaining({
        recordId: 'NAD',
        nodePath: 'SG2[1]',
        message: 'Mandatory group SG2 occurs 0 times, at least 1 required',
      }),
    ]);
    const { issues } = buildTree(grammar, numbered(['UNH', 'NAD']));
    expect(only(issues)).toMatchObject({ recordId: 'LOC', nodePath: 'SG2[1]/LOC[1]', segment: 2 });
    expect(issues[0]).not.toHaveProperty('field');
  });

  it('REQ-GRM-004 reports a record repeated over max with its node path', () => {
    const ids = [...VALID.slice(0, 11), ...Array<string>(100).fill('QTY'), 'UNS', 'UNT'];
    const { tree, issues } = build(ids);
    expect(only(issues)).toMatchObject({
      severity: 'error',
      recordId: 'QTY',
      nodePath: 'SG25[3]/QTY[100]',
      segment: 111,
      offset: 2200,
      message: 'Record QTY repeats more than 99 times',
    });
    expect(tree.c?.[7]?.c).toHaveLength(101);
  });

  it('REQ-GRM-004 reports a group repeated over max', () => {
    const ids = ['UNH', 'BGM', 'DTM', ...Array<string>(100).fill('NAD'), 'UNS', 'UNT'];
    const { issues } = build(ids);
    expect(only(issues)).toMatchObject({
      recordId: 'NAD',
      nodePath: 'SG2[100]',
      message: 'Group SG2 repeats more than 99 times',
    });
  });

  it('REQ-GRM-004 reports an unknown record as an error under unknownRecord: error', () => {
    const ids = [...VALID.slice(0, 10), 'FTX', ...VALID.slice(10)];
    const { tree, issues } = build(ids);
    expect(only(issues)).toEqual({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      kind: 'record.unknown',
      recordId: 'FTX',
      nodePath: 'SG25[2]/FTX[1]',
      segment: 11,
      offset: 200,
      message: 'Record FTX is not defined in the grammar structure',
    });
    expect(tree.c?.[6]?.c?.map((n) => n.rec)).toEqual(['LIN', 'FTX']);
  });

  it('REQ-GRM-004 reports an unknown record as a warning under unknownRecord: warn', () => {
    const grammar = ordersGrammar({ syntax: { strictness: { unknownRecord: 'warn' } } });
    const ids = [...VALID.slice(0, 10), 'FTX', ...VALID.slice(10)];
    const { issues } = build(ids, grammar);
    expect(only(issues)).toMatchObject({ severity: 'warning', nodePath: 'SG25[2]/FTX[1]' });
  });

  it('REQ-GRM-004 reports a record out of order', () => {
    const ids = ['UNH', 'BGM', 'DTM', 'NAD', 'DTM', 'LIN', 'QTY', 'LIN', 'BGM', 'UNS', 'UNT'];
    const { issues } = build(ids);
    expect(issues).toEqual([
      expect.objectContaining({
        severity: 'error',
        recordId: 'DTM',
        nodePath: 'SG2[1]/DTM[1]',
        segment: 5,
        offset: 80,
        message: 'Record DTM is out of order',
      }),
      expect.objectContaining({ recordId: 'BGM', nodePath: 'SG25[2]/BGM[1]', segment: 9 }),
    ]);
  });

  it('REQ-GRM-004 finish is idempotent and push after finish fails', () => {
    const builder = new TreeBuilder(ordersGrammar());
    const first = builder.finish();
    expect(builder.finish().tree).toBe(first.tree);
    expect(() => builder.push({ id: 'UNH', fields: {} })).toThrow(/after finish/);
  });

  it('REQ-GRM-004 issues without a source position leave segment and offset unset', () => {
    const builder = new TreeBuilder(ordersGrammar());
    builder.push({ id: 'BGM', fields: {} });
    const issue = builder.finish().issues[0];
    expect(issue).toMatchObject({ recordId: 'UNH' });
    expect(issue).not.toHaveProperty('segment');
    expect(issue).not.toHaveProperty('offset');
  });
});

describe('linear matching (AC5)', () => {
  it.each([1_000, 10_000, 200_000])(
    'REQ-GRM-003 performs a bounded number of transitions per record for %i order lines',
    (lines) => {
      const builder = new TreeBuilder(ordersGrammar());
      let records = 0;
      for (const token of orderLines(lines)) {
        builder.push(token);
        records++;
      }
      const { issues } = builder.finish();
      expect(issues).toEqual([]);
      expect(records).toBe(lines * 2 + 6);
      // Per order line: LIN pops the previous SG25 (exit, 2 checks), enters a new one (entry,
      // candidates) and QTY checks one candidate. The bound does not depend on the input size.
      expect(builder.transitions / records).toBeLessThanOrEqual(4);
    },
  );
});
