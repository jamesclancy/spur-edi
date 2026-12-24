import { describe, expect, it } from 'vitest';
import { interchanges, parseEdi, sniffEdi } from '../src/compare/edi.ts';
import { parseIgnore } from '../src/compare/ignore.ts';
import { compareFiles } from '../src/compare/index.ts';

const b = (text: string) => Buffer.from(text);

/** An X12 interchange with an invented transaction set (REQ-GRM-012) in a real envelope. */
function x12(opts: {
  isa13?: string;
  date?: string;
  time?: string;
  gs06?: string;
  st02?: string;
  value?: string;
}) {
  const {
    isa13 = '000000001',
    date = '261221',
    time = '0930',
    gs06 = '1',
    st02 = '0001',
    value = 'PO-1',
  } = opts;
  return (
    `ISA*00*          *00*          *ZZ*SENDER         *ZZ*RECEIVER       *${date}*${time}*U*00401*${isa13}*0*P*>~\n` +
    `GS*ZZ*SENDER*RECEIVER*20${date}*${time}*${gs06}*X*004010~\n` +
    `ST*999*${st02}~\nZZA*${value}*12>3~\nSE*3*${st02}~\n` +
    `GE*1*${gs06}~\nIEA*1*${isa13}~\n`
  );
}

function edifact(opts: {
  una?: boolean;
  ref?: string;
  date?: string;
  unh?: string;
  value?: string;
  group?: boolean;
}) {
  const {
    una = true,
    ref = 'REF1',
    date = '261221:0930',
    unh = '1',
    value = 'PO-1',
    group = false,
  } = opts;
  return (
    `${una ? "UNA:+.? '" : ''}UNB+UNOC:3+SENDER:14+RECEIVER:14+${date}+${ref}'` +
    (group ? `UNG+ORDERS+SENDER:14+RECEIVER:14+${date}+G${ref}+UN+D:96A'` : '') +
    `UNH+${unh}+ORDERS:D:96A:UN'BGM+220+${value}+9'QTY+21:48.5'UNT+4+${unh}'` +
    (group ? `UNE+1+G${ref}'` : '') +
    `UNZ+1+${ref}'`
  );
}

describe('compare rules (format "Compare rules")', () => {
  it('AC3 semantic compare passes X12 output differing only in control numbers and envelope dates', () => {
    const want = x12({});
    const got = x12({ isa13: '000000777', date: '270101', time: '1200', gs06: '55', st02: '0042' });
    expect(compareFiles(b(got), b(want), 'semantic')).toEqual({ equal: true });
  });

  it('AC3 semantic compare fails X12 output with a changed body value', () => {
    const result = compareFiles(b(x12({ value: 'PO-2' })), b(x12({})), 'semantic');
    expect(result.equal).toBe(false);
  });

  it('AC3 semantic compare passes EDIFACT output differing only in control numbers and envelope dates', () => {
    const want = edifact({ group: true });
    const got = edifact({ group: true, ref: 'REF9', date: '270101:1200', unh: '77' });
    expect(compareFiles(b(got), b(want), 'semantic')).toEqual({ equal: true });
  });

  it('AC3 semantic compare fails EDIFACT output with a changed body value', () => {
    const result = compareFiles(b(edifact({ value: 'PO-9' })), b(edifact({})), 'semantic');
    expect(result).toEqual({ equal: false, reason: 'differs (semantic compare)' });
  });

  it('AC3 semantic compare still checks counts and UNA presence', () => {
    const want = edifact({});
    expect(compareFiles(b(want.replace('UNT+4', 'UNT+5')), b(want), 'semantic').equal).toBe(false);
    expect(compareFiles(b(edifact({ una: false })), b(want), 'semantic')).toEqual({
      equal: false,
      reason: 'differs (UNA service string advice)',
    });
    expect(compareFiles(b(`${want}UNB+X'`), b(want), 'semantic')).toEqual({
      equal: false,
      reason: 'differs (segment count)',
    });
    expect(compareFiles(b(x12({})), b(want), 'semantic').equal).toBe(false);
  });

  it('AC3 byte compare fails on any difference', () => {
    const want = edifact({});
    expect(compareFiles(b(want), b(want), 'byte')).toEqual({ equal: true });
    expect(compareFiles(b(edifact({ ref: 'REF2' })), b(want), 'byte')).toEqual({
      equal: false,
      reason: 'differs (byte compare)',
    });
    expect(compareFiles(b(`${want}\n`), b(want), 'byte').equal).toBe(false);
  });

  it('format semantic json ignores key order and compares numbers as decimals', () => {
    const want = '{"a":1.0,"b":[{"x":"1"},{"y":2}],"c":12345678901234567890.5}';
    const got = '{"c":12345678901234567890.50,"b":[{"x":"1"},{"y":2.00}],"a":1.00}';
    expect(compareFiles(b(got), b(want), 'semantic')).toEqual({ equal: true });
    expect(compareFiles(b(got.replace('.50', '.51')), b(want), 'semantic').equal).toBe(false);
    expect(compareFiles(b('{"a":"1.0"}'), b('{"a":1.0}'), 'semantic').equal).toBe(false);
    expect(compareFiles(b('[1,2]'), b('[1]'), 'semantic').equal).toBe(false);
    expect(compareFiles(b('{"a":1,"b":2}'), b('{"a":1}'), 'semantic').equal).toBe(false);
    expect(compareFiles(b('not json'), b(want), 'semantic')).toEqual({
      equal: false,
      reason: 'differs (not valid JSON)',
    });
    expect(compareFiles(b(want), b('{bad'), 'semantic').equal).toBe(false);
  });

  it('format ignore entries drop generated values from json and EDI trees', () => {
    const want =
      '{"header":{"created":"2026-01-01","id":"A"},"lines":[{"at":"x","n":1},{"at":"y","n":2}]}';
    const got =
      '{"header":{"created":"2027-02-02","id":"A"},"lines":[{"at":"p","n":1},{"at":"q","n":2}]}';
    expect(compareFiles(b(got), b(want), 'semantic').equal).toBe(false);
    expect(compareFiles(b(got), b(want), 'semantic', ['header:created', 'lines:at'])).toEqual({
      equal: true,
    });
    expect(compareFiles(b(got), b(want), 'semantic', ['header:created', 'lines[1]:at']).equal).toBe(
      false,
    );
    expect(
      compareFiles(b(got), b(want), 'semantic', [
        'header/created',
        'lines[1]:at',
        'lines[last]:at',
      ]),
    ).toEqual({ equal: true });
    expect(compareFiles(b('{"a":[1,2]}'), b('{"a":[3,2]}'), 'semantic', ['a[1]'])).toEqual({
      equal: true,
    });

    const ediWant = edifact({});
    const ediGot = ediWant.replace('BGM+220+PO-1+9', 'BGM+220+PO-X+9');
    expect(compareFiles(b(ediGot), b(ediWant), 'semantic', ['SG1/BGM:2'])).toEqual({ equal: true });
    expect(compareFiles(b(ediGot), b(ediWant), 'semantic', ['BGM[1]'])).toEqual({ equal: true });
    expect(compareFiles(b(ediGot), b(ediWant), 'semantic', ['BGM:1']).equal).toBe(false);
    const qty = ediWant.replace('QTY+21:48.5', 'QTY+21:49');
    expect(compareFiles(b(qty), b(ediWant), 'semantic', ['QTY[last]:1.2'])).toEqual({
      equal: true,
    });
  });

  it('format an EDI ignore entry with a named field is refused rather than ignoring nothing (Q-286)', () => {
    const ediWant = edifact({});
    const ediGot = ediWant.replace('BGM+220+PO-1+9', 'BGM+220+PO-X+9');
    for (const entry of ['BGM:C002.1001', 'BGM:0', 'BGM:2.x']) {
      expect(compareFiles(b(ediWant), b(ediWant), 'semantic', [entry])).toEqual({
        equal: false,
        reason: 'cannot be compared: an ignore entry names an EDI field that is not a position',
      });
    }
    expect(compareFiles(b(ediGot), b(ediWant), 'semantic', ['BGM:2'])).toEqual({ equal: true });
  });

  it('format semantic compare of xml, csv and fixed is refused rather than passed (Q-286)', () => {
    expect(compareFiles(b('<a/>'), b('<a/>'), 'semantic')).toEqual({
      equal: false,
      reason: 'cannot be compared semantically (editype not supported by this runner yet)',
    });
    expect(compareFiles(b('a;b'), b('a;b'), 'semantic').equal).toBe(false);
  });

  it('format EDI parsing honours the release character, line breaks and trailing empties', () => {
    const parsed = parseEdi("UNA:+.? 'UNB+UNOC:3+A?+B:14++261221:0930+R'\r\nUNH+1+X::'UNZ+1+R'");
    expect(parsed?.segments[0]).toEqual({
      tag: 'UNB',
      elements: [['UNOC', '3'], ['A+B', '14'], [], ['261221', '0930'], ['R']],
    });
    expect(parsed?.segments[1]?.elements).toEqual([['1'], ['X']]);
    expect(parseEdi('ISA*short')).toBeUndefined();
    expect(parseEdi('UNA:+')).toBeUndefined();
    expect(parseEdi('hello')).toBeUndefined();
    expect(sniffEdi('\uFEFF  ISA*')).toBe('x12');
    expect(parseEdi("UNB+UNOC:3+S:14+R:14+1:2+REF'")?.una).toBeUndefined();
  });

  it('format interchanges carry receiver and control numbers', () => {
    const [x] = interchanges(parseEdi(x12({})) ?? { editype: 'x12', segments: [] });
    expect(x).toEqual({
      standard: 'x12',
      receiver: 'ZZ:RECEIVER',
      control: '000000001',
      groups: ['1'],
      messages: ['0001'],
    });
    const [e] = interchanges(
      parseEdi(edifact({ group: true })) ?? { editype: 'edifact', segments: [] },
    );
    expect(e).toMatchObject({
      standard: 'edifact',
      receiver: '14:RECEIVER',
      control: 'REF1',
      groups: ['GREF1'],
      messages: ['1'],
    });
  });

  it('format ignore entries are node paths with an optional field', () => {
    expect(parseIgnore('SG2[last]/NAD:3.1')).toEqual({
      steps: [{ name: 'SG2', index: 'last' }, { name: 'NAD' }],
      field: '3.1',
    });
    expect(() => parseIgnore('BGM:')).toThrow('empty field');
    expect(() => parseIgnore('BGM[0]')).toThrow('starts at 1');
    expect(() => parseIgnore('BGM[x]')).toThrow('not a node path');
  });
});
