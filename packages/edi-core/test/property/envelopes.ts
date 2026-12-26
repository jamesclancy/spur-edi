// Envelope records for the EDIFACT and X12 property suites: header values are fixed, control
// references match, and counts (UNT, SE, GE, IEA) are filled after generation, so the generated
// trees are valid documents (REQ-GRM-010).
import * as fc from 'fast-check';
import type { GeneratedFields } from '../../../test-fixtures/src/arbitraries/index.ts';
import type { Node } from '../../src/index.ts';

const MESSAGE_REF = '1';

export const edifactRecords: Readonly<Record<string, fc.Arbitrary<GeneratedFields>>> = {
  UNH: fc.constant({
    '0062': MESSAGE_REF,
    S009: { '0065': 'ORDERS', '0052': 'D', '0054': '96A', '0051': 'UN' },
  }),
  UNT: fc.constant({ '0074': '0', '0062': MESSAGE_REF }),
};

/** Record nodes (not group nodes) under `node`, `node` itself included when it is one. */
function countRecords(node: Node): number {
  if (node.c === undefined) return 1;
  return node.c.reduce((sum, child) => sum + countRecords(child), 0);
}

/** Fills UNT 0074 with the message's segment count, UNH and UNT included. */
export function fillEdifactCounts(tree: Node): Node {
  const unt = tree.c?.find((n) => n.rec === 'UNT');
  if (unt !== undefined) unt.f['0074'] = String(countRecords(tree));
  return tree;
}

const ICN = '000000001';

export const x12Records: Readonly<Record<string, fc.Arbitrary<GeneratedFields>>> = {
  ISA: fc.constant({
    ISA01: '00',
    ISA03: '00',
    ISA05: 'ZZ',
    ISA06: 'DEMOSENDER',
    ISA07: 'ZZ',
    ISA08: 'DEMORECEIVER',
    ISA09: '261221',
    ISA10: '1200',
    ISA11: '^',
    ISA12: '00501',
    ISA13: ICN,
    ISA14: '0',
    ISA15: 'T',
    ISA16: ':',
  }),
  GS: fc.constant({
    GS01: 'ZZ',
    GS02: 'DEMOAPP',
    GS03: 'PARTNERAPP',
    GS04: '20261221',
    GS05: '1200',
    GS06: '1',
    GS07: 'X',
    GS08: '005010',
  }),
  ST: fc.constant({ ST01: 'ZZ1', ST02: '0001' }),
  SE: fc.constant({ SE01: '0', SE02: '0001' }),
  GE: fc.constant({ GE01: '0', GE02: '1' }),
  IEA: fc.constant({ IEA01: '0', IEA02: ICN }),
};

/**
 * Numbers groups and transaction sets in order and fills SE01 (segments in the set, ST and SE
 * included), GE01 (sets in the group) and IEA01 (groups in the interchange).
 */
export function fillX12Counts(tree: Node): Node {
  const groups = (tree.c ?? []).filter((n) => n.rec === 'FUNCTIONAL_GROUP');
  let setNumber = 0;
  groups.forEach((group, g) => {
    const gs = group.c?.find((n) => n.rec === 'GS');
    const ge = group.c?.find((n) => n.rec === 'GE');
    const sets = (group.c ?? []).filter((n) => n.rec === 'TRANSACTION_SET');
    for (const set of sets) {
      setNumber += 1;
      const control = String(setNumber).padStart(4, '0');
      const st = set.c?.find((n) => n.rec === 'ST');
      const se = set.c?.find((n) => n.rec === 'SE');
      if (st !== undefined) st.f = { ...st.f, ST02: control };
      if (se !== undefined) se.f = { SE01: String(countRecords(set)), SE02: control };
    }
    if (gs !== undefined) gs.f = { ...gs.f, GS06: String(g + 1) };
    if (ge !== undefined) ge.f = { GE01: String(sets.length), GE02: String(g + 1) };
  });
  const iea = tree.c?.find((n) => n.rec === 'IEA');
  if (iea !== undefined) iea.f = { ...iea.f, IEA01: String(groups.length) };
  return tree;
}

/** WP-704: an IDoc control record with fixed values; the writer fills the data record headers. */
export const idocRecords: Readonly<Record<string, fc.Arbitrary<GeneratedFields>>> = {
  EDI_DC40: fc.constant({
    DOCNUM: '1',
    SNDPRT: 'LS',
    SNDPRN: 'DEMOSND',
    RCVPRT: 'LS',
    RCVPRN: 'DEMORCV',
    IDOCTYP: 'ZZDEMO01',
  }),
};

export const tradacomsRecords: Readonly<Record<string, fc.Arbitrary<GeneratedFields>>> = {
  STX: fc.constant({
    syntax: { code: 'ANAA', version: '1' },
    from: { code: '5012345000017', name: 'DEMO SENDER' },
    unto: { code: '5012345000024', name: 'DEMO RECEIVER' },
    date: { date: '261226' },
    senderRef: 'TX0001',
    appRef: 'ZZDEMO',
  }),
  MHD: fc.constant({ msgRef: '0', type: { code: 'ZZDEMO', version: '1' } }),
  MTR: fc.constant({ segmentCount: '0' }),
  END: fc.constant({ messageCount: '0' }),
};

/**
 * Numbers the messages 1..n (Q-825) and fills MTR segment counts (MHD and MTR included) and the
 * END message count.
 */
export function fillTradacomsCounts(tree: Node): Node {
  const messages = (tree.c ?? []).filter((n) => n.rec === 'MESSAGE');
  messages.forEach((message, i) => {
    const mhd = message.c?.find((n) => n.rec === 'MHD');
    const mtr = message.c?.find((n) => n.rec === 'MTR');
    if (mhd !== undefined) mhd.f = { ...mhd.f, msgRef: String(i + 1) };
    if (mtr !== undefined) mtr.f = { segmentCount: String(countRecords(message)) };
  });
  const end = tree.c?.find((n) => n.rec === 'END');
  if (end !== undefined) end.f = { messageCount: String(messages.length) };
  return tree;
}
