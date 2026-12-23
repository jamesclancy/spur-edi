import type { Node } from '@spur/edi-core';
import { describe, expect, it } from 'vitest';
import type { MappingDef } from '../../index.js';
import {
  createDoc,
  defineMapping,
  MAX_READ_FIELD,
  MAX_READ_PATH,
  MAX_TRACKED_READS,
  ReadTracker,
  type RunResult,
  runMapping,
  type SdkHost,
} from '../../src/runtime/index.ts';
import { CASES, ORDERS_TREE } from '../conformance/cases.ts';
import { caseInput } from '../conformance/drivers.ts';

// WP-205 part 2: the SDK runtime records the input fields a mapping reads when the test bench
// asks for it (`trackReads`), by structure path and field address without repeats (AC11).

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const tree = (): Node => clone(ORDERS_TREE) as Node;
const tracked = () => {
  const tracker = new ReadTracker();
  return { tracker, doc: createDoc(tree(), 'edifact', 'ORDERS_D96A', tracker) };
};

describe('WP-205 read tracking', () => {
  it('section-14 AC11 field reads, filters and relative paths are recorded by structure path', () => {
    const { tracker, doc } = tracked();
    doc.value('BGM', '1004');
    doc.require('BGM', 'C002.1001');
    doc.decimal('SG25[1]/QTY[C186.6063=21]', 'C186.6060');
    doc.count('SG2/NAD[3035=BY]');
    const sg = doc.all('SG25')[1];
    sg?.one('LIN')?.get('C212[2].7140');
    sg?.all('QTY[C186.6063!=1]');
    doc.one('DTM[C507.2005=137]')?.get('C507.2380');
    doc.value('MISSING', '9999');
    expect(tracker.result()).toEqual({
      reads: [
        ['BGM', '1004'],
        ['BGM', 'C002.1001'],
        ['SG25/QTY', 'C186.6063'],
        ['SG25/QTY', 'C186.6060'],
        ['SG2/NAD', '3035'],
        ['SG25/LIN', 'C212.7140'],
        ['DTM', 'C507.2005'],
        ['DTM', 'C507.2380'],
        ['MISSING', '9999'],
      ],
    });
  });

  it('section-14 AC11 nodes the mapping adds to the input keep their structure path', () => {
    const { tracker, doc } = tracked();
    doc.add('SG99/X', { a: '1' }).get('a');
    doc.set('BGM', { '1225': '5' }).get('1225');
    doc.one('SG25')?.add('Y').get('b');
    expect(tracker.result().reads).toEqual([
      ['SG99/X', 'a'],
      ['BGM', '1225'],
      ['SG25/Y', 'b'],
    ]);
  });

  it('section-14 AC11 tracking never makes a call throw that would not throw without it', () => {
    const { tracker, doc } = tracked();
    const plain = createDoc(tree(), 'edifact', 'ORDERS_D96A');
    for (const d of [doc, plain]) {
      expect(d.value('MISSING', 42 as unknown as string)).toBeNull();
      expect(d.value('MISSING', '!bad')).toBeNull();
    }
    expect(tracker.result()).toEqual({ reads: [] });
  });

  it('section-14 AC11 reads past the bounds are dropped and the list is marked incomplete', () => {
    const many = new ReadTracker();
    for (let i = 0; i <= MAX_TRACKED_READS; i++) many.field('BGM', `F${i}`);
    many.field('BGM', 'F0');
    expect(many.result().reads).toHaveLength(MAX_TRACKED_READS);
    expect(many.result().incomplete).toBe(true);

    const long = new ReadTracker();
    long.field('x'.repeat(MAX_READ_PATH + 1), '1004');
    long.field('BGM', `F${'x'.repeat(MAX_READ_FIELD)}`);
    expect(long.result()).toEqual({ reads: [], incomplete: true });
  });

  it('section-14 AC11 runMapping records reads only when the input asks for them', () => {
    const input = caseInput(CASES[0] as (typeof CASES)[number]);
    const host = {} as SdkHost;
    const mapping: MappingDef = defineMapping({
      from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
      to: { editype: 'json', messageType: 'out' },
      map(inn) {
        inn.value('BGM', '1004');
      },
    });
    const run = (extra: object) =>
      JSON.parse(runMapping(mapping, JSON.stringify({ ...input, ...extra }), host)) as RunResult;
    expect(run({})).not.toHaveProperty('reads');
    expect(run({ trackReads: true }).reads).toEqual({ reads: [['BGM', '1004']] });
  });
});
