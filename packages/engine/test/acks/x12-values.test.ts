import type { GrammarDocument, RecordDef } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { profile, X12_SETTINGS } from '../envelope/support.ts';
import { events } from '../framework/support.ts';
import {
  ACK_997,
  ACK_999_ST03,
  acknowledge,
  ackWorld,
  demoSet,
  warnings,
  x12File,
} from './support.ts';

// WP-308d: ST03 of a generated 999 (R-10, Q-445), and the values a TA1 copies from the inbound ISA
// (R-13, Q-446).

const CONVENTION = '005010X231A1';
const withConvention = {
  envelopeProfiles: [profile('p-x12', { ...X12_SETTINGS, gsVersion: CONVENTION })],
};
const ST = ACK_999_ST03.records?.ST as RecordDef;
/** The 999 records with ST03 mandatory, as the X231A1 guide has it. */
const ACK_999_ST03_REQUIRED: GrammarDocument = {
  ...ACK_999_ST03,
  records: {
    ...ACK_999_ST03.records,
    ST: {
      ...ST,
      fields: (ST.fields ?? []).map((f) => (f.id === 'ST03' ? { ...f, req: true } : f)),
    },
  },
};
const ta1997 = { kind: 'x12-997', when: 'always', ta1: true } as const;

/** The warning of a TA1 that was not sent because of one copied field. */
const ta1NotSent = (field: string) =>
  expect.objectContaining({
    level: 'warn',
    code: 'ACK_NOT_SENT',
    message: expect.stringContaining(field),
    data: { messageType: 'TA1', field },
  });

/**
 * A file with the partner's segment terminator, so that ours can be in a value of its ISA, and other
 * values in ISA09, ISA10 or ISA13, with IEA02 to match.
 */
function withIsa(
  values: { isa09?: string; isa10?: string; isa13?: string },
  segment = '~',
): string {
  const { isa09 = '261221', isa10 = '0930', isa13 = '000000007' } = values;
  return x12File([[demoSet('0001')]])
    .replaceAll('~', segment)
    .replace('*261221*0930*^*00501*000000007*', `*${isa09}*${isa10}*^*00501*${isa13}*`)
    .replace('IEA*1*000000007', `IEA*1*${isa13}`);
}

describe('WP-308d ST03 of a generated 999', () => {
  it('AC1 R-10 Q-445 REQ-ACK-001 REQ-ENV-001 a 999 grammar with ST03 gets the gsVersion of its group', async () => {
    const world = await ackWorld({ kind: 'x12-999', when: 'always' }, withConvention, [
      ACK_997,
      ACK_999_ST03,
    ]);
    const { contents } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(contents).toHaveLength(1);
    expect(contents[0]).toContain(`*1*X*${CONVENTION}~ST*999*0001*${CONVENTION}~`);
  });

  it('AC1 R-10 Q-445 REQ-ACK-001 a 999 grammar with a mandatory ST03 gets it, in the stored tree too', async () => {
    const world = await ackWorld({ kind: 'x12-999', when: 'always' }, withConvention, [
      ACK_997,
      ACK_999_ST03_REQUIRED,
    ]);
    const { documents, trees, contents } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(documents.map((d) => [d.messageType, d.status])).toEqual([['999', 'ok']]);
    expect(trees[0]?.c?.[0]).toEqual({
      rec: 'ST',
      f: { ST01: '999', ST02: '0001', ST03: CONVENTION },
    });
    expect(contents[0]).toContain(`~ST*999*0001*${CONVENTION}~`);
  });

  it('AC2 R-10 REQ-ACK-001 a 997 is written as before, also when its grammar declares ST03', async () => {
    const st03 = { ...ACK_997, records: { ...ACK_997.records, ST: ACK_999_ST03.records?.ST } };
    const world = await ackWorld({ kind: 'x12-997', when: 'always' }, withConvention, [
      st03 as typeof ACK_997,
    ]);
    const { contents } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(contents[0]).toContain(`*1*X*${CONVENTION}~ST*997*0001~ZGR`);
  });
});

describe('WP-308d values a TA1 copies from the inbound ISA', () => {
  it('AC3 R-13 Q-446 REQ-ACK-001 a TA1 value holding our segment terminator is not written', async () => {
    const world = await ackWorld(ta1997);
    const input = withIsa({ isa13: '0000~0007' }, "'");
    expect(input).toContain("*0000~0007*0*P*:'GS*");
    const { id, documents } = await acknowledge(world, input);
    expect(documents.map((d) => d.messageType)).toEqual(['997']);
    expect(await warnings(world, id)).toEqual([ta1NotSent('TA101')]);
  });

  it.each([
    ['ISA09', { isa09: '2412AB' }, 'TA102'],
    ['ISA10', { isa10: '12:3' }, 'TA103'],
  ] as const)(
    'AC4 R-13 REQ-ACK-001 a malformed %s produces no TA1 and a warning naming the field',
    async (_, values, field) => {
      const world = await ackWorld(ta1997);
      const { id, documents } = await acknowledge(world, withIsa(values));
      expect(documents.map((d) => d.messageType)).toEqual(['997']);
      expect(await warnings(world, id)).toEqual([ta1NotSent(field)]);
    },
  );

  it('AC4 R-13 REQ-ACK-001 a well-formed value holding one of our separators is not written', async () => {
    // A digit as our repetition separator: ISA13 000000007 holds it.
    const settings = { ...X12_SETTINGS, repetitionSeparator: '7' };
    const world = await ackWorld(ta1997, { envelopeProfiles: [profile('p-x12', settings)] });
    const { id, documents } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(documents.map((d) => d.messageType)).not.toContain('TA1');
    expect(await warnings(world, id)).toContainEqual(ta1NotSent('TA101'));
  });

  it('AC4 R-13 REQ-ACK-001 a valid ISA still gets its TA1', async () => {
    const world = await ackWorld(ta1997);
    const { id, documents, contents } = await acknowledge(world, x12File([[demoSet('0001')]]));
    expect(documents.map((d) => d.messageType)).toEqual(['TA1', '997']);
    expect(contents[0]).toContain('~TA1*000000007*261221*0930*A*000~');
    expect(await warnings(world, id)).toEqual([]);
  });

  it('AC5 R-13 REQ-CON-008 no event or log line holds the copied value', async () => {
    const cases = [
      [{ isa13: '0000~0007' }, "'", '0000~0007'],
      [{ isa09: '2412AB' }, '~', '2412AB'],
      [{ isa10: '12:3' }, '~', '12:3'],
    ] as const;
    for (const [values, segment, value] of cases) {
      const world = await ackWorld(ta1997);
      const { id } = await acknowledge(world, withIsa(values, segment));
      const all = [...(await events(world, id)), ...world.lines];
      expect(all.length).toBeGreaterThan(0);
      expect(JSON.stringify(all)).not.toContain(value);
    }
  });
});
