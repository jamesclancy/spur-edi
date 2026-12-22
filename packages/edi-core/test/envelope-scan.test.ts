// The envelope scan (WP-113, REQ-ENG-008): on every EDIFACT and X12 golden input, and on edge
// cases the byte scan handles itself, `scanEnvelope` finds the same interchanges, groups and
// document byte ranges as a full parse.
// biome-ignore lint/style/noRestrictedImports: the test reads the golden inputs of packages/test-fixtures; the codec does no I/O (REQ-CON-002).
import { readdirSync, readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import {
  edifactCodec,
  parseEdifactInterchange,
  scanEdifactEnvelope,
  scanX12Envelope,
  snapshotEdifactEnvelope,
  tokenizeEdifact,
  tokenizeX12,
  x12Codec,
} from '../src/index.ts';
import { ordersGrammar } from './grammar.ts';
import { demoGrammar } from './x12-grammar.ts';
import { demoInterchange, isa } from './x12-interchange.ts';

const fixtures = new URL('../../test-fixtures/', import.meta.url);
const edifact = ordersGrammar();
const x12 = demoGrammar();

/** The input bytes of every golden case of `editype`. */
function goldenInputs(editype: string): [string, Uint8Array][] {
  const root = new URL(`${editype}/`, fixtures);
  return readdirSync(root).map((name) => {
    const dir = new URL(`${name}/`, root);
    const file = readdirSync(dir).find((f) => f.startsWith('input.')) as string;
    return [name, new Uint8Array(readFileSync(new URL(file, dir)))];
  });
}

const bytes = (text: string, encoding = 'latin1'): Uint8Array =>
  new Uint8Array(iconv.encode(text, encoding));

/** The scan and the tokenizer's envelope lists of an EDIFACT input, as plain data. */
function edifactBoth(input: Uint8Array) {
  const scanned = snapshotEdifactEnvelope(scanEdifactEnvelope(input));
  const tokenized = snapshotEdifactEnvelope(tokenizeEdifact(input, edifact).interchanges ?? []);
  return { scanned, tokenized };
}

const UNB = "UNB+UNOC:3+SENDER:14+RECEIVER:ZZ+261221:1200+IC1'";
const MESSAGE = "UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'UNT+3+1'";

describe('envelope scan: EDIFACT', () => {
  const cases = goldenInputs('edifact');

  it('REQ-ENG-008 AC1 covers every EDIFACT golden case', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it.each(cases)('REQ-ENG-008 AC1 golden %s: same ranges and count as a full parse', (_, input) => {
    const { scanned, tokenized } = edifactBoth(input);
    expect(scanned).toEqual(tokenized);
    const parsed = parseEdifactInterchange(input, edifact);
    const documents = scanned.flatMap((ic) => ic.documents);
    const fromParse = parsed.documents.flatMap((d) => (d.boundary ? [d.boundary] : []));
    expect(documents.map((d) => d.range)).toEqual(fromParse.map((d) => d.range));
    expect(documents).toHaveLength(fromParse.length);
  });

  it('REQ-ENG-008 the codec exposes the scan as scanEnvelope', () => {
    const input = bytes(`${UNB}${MESSAGE}UNZ+1+IC1'`);
    expect(edifactCodec.scanEnvelope?.(input)).toEqual(scanEdifactEnvelope(input));
    const [ic] = snapshotEdifactEnvelope(scanEdifactEnvelope(input));
    expect(ic?.documents).toEqual([
      {
        range: { start: UNB.length, end: UNB.length + MESSAGE.length },
        messageType: 'ORDERS',
        reference: '1',
      },
    ]);
    expect(ic?.header.fields.S004).toEqual({ '0017': '261221', '0019': '1200' });
    expect(ic?.trailer?.fields['0036']).toBe('1');
  });

  it.each([
    [
      'released terminators and release pairs',
      `UNA:+.? '${UNB}UNH+1+ORDERS:D:96A:UN'FTX+AAI+++A?'B??'C??'UNT+3+1'UNZ+1+IC1'`,
    ],
    [
      'custom separators per interchange',
      `UNA|*.! #UNB*UNOC|3*S*R*261221|1200*A#UNH*1*ORDERS|D|96A|UN#UNT*2*1#UNZ*1*A#UNA:+.? 'UNB+UNOC:3+S+R+261221:1200+B'UNH+2+ORDERS:D:96A:UN'UNT+2+2'UNZ+1+B'`,
    ],
    [
      'no release character',
      `UNA:+.  '${UNB}UNH+1+ORDERS:D:96A:UN'FTX+AAI+++A?'UNT+3+1'UNZ+1+IC1'`,
    ],
    [
      'syntax version 4 without a UNA',
      `UNB+UNOC:4+S+R+20261221:1200+V4'UNH+1+ORDERS:D:96A:UN'FTX+AAI+++A*B'UNT+3+1'UNZ+1+V4'`,
    ],
    ['line breaks between segments', `${UNB}\r\n${MESSAGE.replaceAll("'", "'\r\n")}UNZ+1+IC1'\n`],
    ['a byte order mark', `\uFEFF${UNB}${MESSAGE}UNZ+1+IC1'`],
    ['groups', `${UNB}UNG+ORDERS+G:14+R:ZZ+261221:1200+7+UN+D:96A'${MESSAGE}UNE+1+7'UNZ+1+IC1'`],
    [
      'a group without UNE and a message without UNT',
      `${UNB}UNG+ORDERS+G+R+261221:1200+7'UNH+1+ORDERS:D:96A:UN'BGM+220'UNZ+1+IC1'`,
    ],
    [
      'segments outside messages and stray trailers',
      `${UNB}BGM+1'UNT+2+1'UNE+1+1'${MESSAGE}DTM+1'UNZ+1+IC1'UNZ+1+X'`,
    ],
    [
      'invalid tags',
      `${UNB}UNH+1+ORDERS:D:96A:UN'bgm+1'B:M+1'BG'BGMX'BGM?+1'BGM+2'UNT+3+1'UNZ+1+IC1'`,
    ],
    ['an unterminated last segment', `${UNB}${MESSAGE}UNZ+1+IC1`],
    ['a short unterminated last segment', `${UNB}${MESSAGE}UN`],
    ['a release character at the end', `${UNB}${MESSAGE}UNZ+1+IC1?`],
    ['a UNA alone', 'UNA:+.? '],
    ['a broken UNA', `UNA:+:? '${UNB}${MESSAGE}UNZ+1+IC1'`],
    ['an unsupported syntax identifier', `UNB+UNOX:3+S+R+261221:1200+IC1'${MESSAGE}UNZ+1+IC1'`],
    ['two interchanges, the first without UNZ', `${UNB}${MESSAGE}${UNB}${MESSAGE}UNZ+1+IC1'`],
  ])('REQ-ENG-008 AC1 %s: same as the tokenizer', (_, text) => {
    const { scanned, tokenized } = edifactBoth(
      bytes(text, text.startsWith('\uFEFF') ? 'utf-8' : 'latin1'),
    );
    expect(scanned).toEqual(tokenized);
  });

  it('REQ-ENG-008 AC1 UTF-8 content (UNOW) keeps exact byte offsets', () => {
    const text = `UNB+UNOW:3+S+R+261221:1200+U'UNH+1+ORDERS:D:96A:UN'FTX+AAI+++Grüße ✓ 𝄞'UNT+3+1'UNZ+1+U'`;
    const { scanned, tokenized } = edifactBoth(bytes(text, 'utf-8'));
    expect(scanned).toEqual(tokenized);
    expect(scanned[0]?.range.end).toBe(bytes(text, 'utf-8').length);
  });

  it('REQ-ENG-008 AC1 Latin-1 envelope values decode with the UNB charset', () => {
    const text = `UNB+UNOC:3+MÜLLER+R+261221:1200+IC1'${MESSAGE}UNZ+1+IC1'`;
    const { scanned, tokenized } = edifactBoth(bytes(text));
    expect(scanned).toEqual(tokenized);
    expect(scanned[0]?.edifact.sender.id).toBe('MÜLLER');
  });

  it('REQ-ENG-008 AC1 UCS-4 input (UNOY) falls back to the decoding envelope pass', () => {
    const text = `UNB+UNOY:3+S+R+261221:1200+W'${MESSAGE}UNZ+1+W'`;
    const { scanned, tokenized } = edifactBoth(bytes(text, 'utf-32be'));
    expect(scanned).toEqual(tokenized);
    expect(scanned[0]?.documents).toHaveLength(1);
  });

  it('REQ-ENG-008 AC1 a UNA with a separator outside ASCII falls back to the decoding pass', () => {
    const text = `UNA:+.?\u00a7'${UNB}${MESSAGE}UNZ+1+IC1'`;
    const { scanned, tokenized } = edifactBoth(bytes(text));
    expect(scanned).toEqual(tokenized);
    expect(scanned[0]?.documents).toHaveLength(1);
  });

  it('REQ-ENG-008 a bare message has no interchange', () => {
    expect(scanEdifactEnvelope(bytes(MESSAGE))).toEqual([]);
    expect(scanEdifactEnvelope(new Uint8Array())).toEqual([]);
  });

  it('REQ-ENG-008 a segment over the size limit is skipped as the tokenizer skips it', () => {
    const text = `${UNB}UNH+1+ORDERS:D:96A:UN'FTX+AAI+++${'A'.repeat(1_048_600)}'UNT+3+1'UNZ+1+IC1'`;
    const { scanned, tokenized } = edifactBoth(bytes(text));
    expect(scanned).toEqual(tokenized);
  });

  it('REQ-ENG-008 AC1 many messages: the count matches the tokenizer', () => {
    const n = 2_000;
    const text = `${UNB}${Array.from({ length: n }, (_, i) => `UNH+${i}+ORDERS:D:96A:UN'BGM+220+PO-${i}+9'UNT+3+${i}'`).join('')}UNZ+${n}+IC1'`;
    const { scanned, tokenized } = edifactBoth(bytes(text));
    expect(scanned[0]?.documents).toHaveLength(n);
    expect(scanned).toEqual(tokenized);
  });
});

describe('envelope scan: EDIFACT property', () => {
  // The byte scan segments the input itself; this keeps it from drifting from `scanSegments`:
  // on generated well-formed interchanges, with random UNA separators, release runs in values,
  // line breaks between segments, groups and several interchanges, it equals the tokenizer.
  const SERVICE = [':', '+', '?', '*', "'", '|', '!', '#', '^', '~', '@', '/'];
  const separators = fc
    .shuffledSubarray(SERVICE, { minLength: 5, maxLength: 5 })
    .map(([component, element, release, repetition, segment]) => ({
      component: component as string,
      element: element as string,
      release: release as string,
      repetition: repetition as string,
      segment: segment as string,
    }));
  const valueChars = fc.constantFrom('A', 'B', '1', ' ', ...SERVICE);
  const value = fc.array(valueChars, { maxLength: 12 }).map((cs) => cs.join(''));
  const interchange = fc.record({
    una: fc.boolean(),
    seps: separators,
    groups: fc.boolean(),
    messages: fc.array(fc.array(value, { minLength: 1, maxLength: 4 }), {
      minLength: 1,
      maxLength: 4,
    }),
    breaks: fc.constantFrom('', '\n', '\r\n'),
  });

  /** One interchange as text, every service character in a value released. */
  function render(
    ic: {
      una: boolean;
      seps: {
        component: string;
        element: string;
        release: string;
        repetition: string;
        segment: string;
      };
      groups: boolean;
      messages: string[][];
      breaks: string;
    },
    n: number,
  ): string {
    const s = ic.una
      ? ic.seps
      : { component: ':', element: '+', release: '?', repetition: ' ', segment: "'" };
    const service = new Set([s.component, s.element, s.release, s.repetition, s.segment]);
    const esc = (v: string) =>
      [...v].map((c) => (service.has(c) ? `${s.release}${c}` : c)).join('');
    const seg = (...parts: string[]) => `${parts.join(s.element)}${s.segment}${ic.breaks}`;
    const ref = `IC${n}`;
    let text = ic.una
      ? `UNA${s.component}${s.element}.${s.release}${s.repetition}${s.segment}`
      : '';
    text += seg('UNB', `UNOC${s.component}3`, 'S', 'R', `261221${s.component}1200`, ref);
    if (ic.groups) text += seg('UNG', 'ORDERS', 'G', 'R', `261221${s.component}1200`, '1');
    ic.messages.forEach((values, m) => {
      text += seg('UNH', `M${m}`, `ORDERS${s.component}D${s.component}96A${s.component}UN`);
      for (const v of values) text += seg('FTX', 'AAI', '', '', esc(v));
      text += seg('UNT', String(values.length + 2), `M${m}`);
    });
    if (ic.groups) text += seg('UNE', String(ic.messages.length), '1');
    text += seg('UNZ', String(ic.groups ? 1 : ic.messages.length), ref);
    return text;
  }

  it('REQ-ENG-008 AC1 property: the byte scan equals the tokenizer on generated interchanges', () => {
    fc.assert(
      fc.property(fc.array(interchange, { minLength: 1, maxLength: 3 }), (ics) => {
        const text = ics.map((ic, i) => render(ic, i)).join('');
        const { scanned, tokenized } = edifactBoth(bytes(text));
        expect(scanned).toEqual(tokenized);
        expect(scanned.flatMap((ic) => ic.documents)).toHaveLength(
          ics.reduce((n, ic) => n + ic.messages.length, 0),
        );
      }),
      { numRuns: 200, seed: 113 },
    );
  });
});

describe('envelope scan: X12', () => {
  const cases = goldenInputs('x12');

  it('REQ-ENG-008 AC1 covers every X12 golden case', () => {
    expect(cases.length).toBeGreaterThanOrEqual(16);
  });

  it.each(cases)('REQ-ENG-008 AC1 golden %s: same ranges and count as a full parse', (_, input) => {
    const scanned = scanX12Envelope(input);
    const tokenized = tokenizeX12(input, x12.grammar);
    // A full parse: read every record, so the interchanges are those of the finished pass.
    for (const _ of tokenized.records);
    expect(scanned).toEqual(tokenized.interchanges);
  });

  it('REQ-ENG-008 the codec exposes the scan as scanEnvelope', () => {
    const input = bytes(demoInterchange([[1, 2], [3]]));
    const scanned = x12Codec.scanEnvelope?.(input) ?? [];
    expect(scanned).toEqual(scanX12Envelope(input));
    expect(scanned[0]?.documents.map((d) => [d.messageType, d.reference, d.group])).toEqual([
      ['ZZ1', '0001', 0],
      ['ZZ1', '0002', 0],
      ['ZZ1', '0003', 1],
    ]);
  });

  const body = 'ZHD*DEMO-1*20261221~ZLN*1*SKU:ACME-1*3~ZTT*1~';
  const gs = 'GS*ZZ*DEMOAPP*PARTNERAPP*20261221*1200*1*X*005010~';
  it.each([
    [
      'two interchanges with line breaks',
      `${demoInterchange()}\r\n${demoInterchange([[2]], { control: '000000002' })}\n`,
    ],
    ['missing trailers', `${isa()}${gs}ST*ZZ1*0001~${body}`],
    ['a new ISA before IEA', `${isa()}${gs}ST*ZZ1*0001~${body}${demoInterchange()}`],
    [
      'invalid segment ids and stray segments',
      `${isa()}ZLN*1~${gs}ST*ZZ1*0001~zhd*1~ZLNXX*1~*1~${body}SE*5*0001~SE*1*9~GE*1*1~GE*1*1~IEA*1*000000001~`,
    ],
    ['a body segment without terminator', `${isa()}${gs}ST*ZZ1*0001~ZHD*DEMO-1`],
    ['white space after the last segment', `${demoInterchange()}  \t`],
    [
      'a body segment of only an id',
      `${isa()}${gs}ST*ZZ1*0001~ZTT~SE*3*0001~GE*1*1~IEA*1*000000001~`,
    ],
    ['a short tag at the end', `${demoInterchange()}ZL`],
  ])('REQ-ENG-008 AC1 %s: same as the tokenizer', (_, text) => {
    const input = bytes(text);
    const tokenized = tokenizeX12(input, x12.grammar);
    expect(scanX12Envelope(input)).toEqual(tokenized.interchanges);
  });

  it('REQ-ENG-008 AC1 non-ASCII bytes in body and envelope segments', () => {
    const text = demoInterchange().replace('DEMO-1', 'DÉMO-1').replace('DEMOAPP', 'DÉMOAPP');
    const input = bytes(text, 'utf-8');
    expect(scanX12Envelope(input)).toEqual(tokenizeX12(input, x12.grammar).interchanges);
  });

  it('REQ-ENG-008 AC1 a line feed as terminator', () => {
    const text = demoInterchange().replaceAll('~', '\r\n').replace(':\r\n', ':\n');
    const input = bytes(`${isa({ segment: '\n' }).slice(0, -1)}\n${text.slice(isa().length)}`);
    expect(scanX12Envelope(input)).toEqual(tokenizeX12(input, x12.grammar).interchanges);
  });

  it('REQ-ENG-008 a scan builds no record tokens: body content is never split', () => {
    // An element over the tokenizer's limit is not read, so the scan does not reject it.
    const long = 'X'.repeat(20_000);
    const text = `${isa()}${gs}ST*ZZ1*0001~ZHD*${long}*20261221~ZTT*1~SE*4*0001~GE*1*1~IEA*1*000000001~`;
    const [ic] = scanX12Envelope(bytes(text));
    expect(ic?.documents).toHaveLength(1);
    expect(ic?.trailer?.id).toBe('IEA');
  });
});
