import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  createCodecRegistry,
  createX12Codec,
  hasErrors,
  ISA_LENGTH,
  type Issue,
  MAX_X12_ELEMENT_LENGTH,
  MAX_X12_SEGMENT_BYTES,
  type Node,
  parseDocument,
  readIsa,
  serializeDocument,
  tokenizeX12,
  treeEquals,
  writeX12Interchange,
  type X12EnvelopeSettings,
  type X12InterchangeInput,
  x12Codec,
  x12EnvelopeInfo,
} from '../src/index.ts';
import { demoDoc, demoGrammar } from './x12-grammar.ts';
import { demoInterchange, demoSet, isa, withSeparators } from './x12-interchange.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (text: string): Uint8Array => enc.encode(text);
const registry = new CodecRegistry().register(x12Codec);
const grammar = demoGrammar();

function parse(text: string | Uint8Array, g = grammar) {
  return parseDocument(typeof text === 'string' ? bytes(text) : text, g, { registry });
}

const envelopeIssues = (issues: readonly Issue[]): Issue[] =>
  issues.filter((i) => i.code === 'ENVELOPE_INVALID');

/** Drops ISA11 and ISA16, the only tree values that name separators (SPEC-Q-175). */
function withoutSeparatorFields(tree: Node): Node {
  const copy = structuredClone(tree);
  const isaNode = copy.c?.find((n) => n.rec === 'ISA');
  if (isaNode !== undefined) {
    delete isaNode.f.ISA11;
    delete isaNode.f.ISA16;
  }
  return copy;
}

/** Byte offset of the `n`th occurrence (1-based) of `needle` in `text`. */
function offsetOf(text: string, needle: string, n = 1): number {
  let at = -1;
  for (let i = 0; i < n; i++) at = text.indexOf(needle, at + 1);
  return at;
}

describe('X12 codec: separators (WP-109)', () => {
  it('AC1 REQ-GRM-008 parses * ~ > and | newline ^ separators into the same tree', () => {
    const canonical = demoInterchange([[1, 2]]);
    const star = withSeparators(canonical, {
      element: '*',
      component: '>',
      segment: '~',
      repetition: '^',
    });
    const pipe = withSeparators(canonical, {
      element: '|',
      component: '^',
      segment: '\n',
      repetition: '{',
    });
    const a = parse(star);
    const b = parse(pipe);
    expect(a.issues).toEqual([]);
    expect(b.issues).toEqual([]);
    expect(treeEquals(withoutSeparatorFields(a.tree), withoutSeparatorFields(b.tree))).toBe(true);
    const lines = a.tree.c?.[1]?.c?.[1]?.c?.[2]?.c?.[0];
    expect(lines).toEqual({
      rec: 'ZLN',
      f: { ZLN01: '1', ZLN02: { 'ZLN02-01': 'SKU', 'ZLN02-02': 'ACME-1' }, ZLN03: '3' },
    });
  });

  it('AC1 REQ-GRM-008 tolerates line breaks after segment terminators and CRLF terminators', () => {
    const canonical = demoInterchange();
    const broken = canonical.replaceAll('~', '~\r\n');
    const crlf = withSeparators(canonical, {
      element: '*',
      component: ':',
      segment: '\n',
      repetition: '^',
    }).replaceAll('\n', '\r\n');
    const base = parse(canonical);
    expect(parse(broken).issues).toEqual([]);
    expect(treeEquals(parse(broken).tree, base.tree)).toBe(true);
    expect(parse(crlf).issues).toEqual([]);
    expect(
      treeEquals(withoutSeparatorFields(parse(crlf).tree), withoutSeparatorFields(base.tree)),
    ).toBe(true);
  });

  it('AC1 REQ-GRM-008 property: any distinct separator set parses into the same tree', () => {
    const pool = [...'!"#$%&\'()*+,/;<=>?@[\\]^_`{|}~'].filter((c) => !'-:'.includes(c));
    const base = withoutSeparatorFields(parse(demoInterchange([[1], [2, 3]])).tree);
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...pool, '\n', '\u0007'), { minLength: 4, maxLength: 4 }),
        ([e, c, s, r]) => {
          const text = withSeparators(demoInterchange([[1], [2, 3]]), {
            element: e as string,
            component: c as string,
            segment: s as string,
            repetition: r as string,
          });
          const parsed = parse(text);
          expect(parsed.issues).toEqual([]);
          expect(treeEquals(withoutSeparatorFields(parsed.tree), base)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('AC1 REQ-GRM-008 reads ISA11 as the repetition separator from 00402 on only', () => {
    const repeated = (version: string, isa11: string) =>
      [
        ...tokenizeX12(
          bytes(
            `${isa({ version, isa11 })}GS*ZZ*A*B*20261221*1200*1*X*004010~ST*ZZ1*0001~ZHD*A^B*20261221~`,
          ),
          demoDoc,
        ).records,
      ].find((r) => r.id === 'ZHD')?.fields.ZHD01;
    expect(repeated('00501', '^')).toEqual(['A', 'B']);
    expect(repeated('00401', 'U')).toBe('A^B');
  });

  it('AC1 REQ-GRM-008 reports clashing or alphanumeric separators as a malformed ISA', () => {
    expect(readIsa(bytes(isa({ component: '*' })), 0)).toMatchObject({ ok: false });
    expect(readIsa(bytes(isa({ segment: 'A' })), 0)).toMatchObject({ ok: false });
    expect(readIsa(bytes(`XSA${isa().slice(3)}`), 0)).toMatchObject({ ok: false });
    expect(readIsa(bytes(isa().replace('DEMOSENDER ', 'DEMOSENDER\u00e9')), 0)).toMatchObject({
      ok: false,
    });
    expect(readIsa(bytes(isa().replace('DEMOSENDER ', 'DEMOSENDER*')), 0)).toMatchObject({
      ok: false,
    });
    expect(readIsa(bytes(isa()), 0)).toMatchObject({ ok: true, separators: { repetition: '^' } });
    expect(ISA_LENGTH).toBe(106);
  });
});

describe('X12 codec: envelope checks (WP-109)', () => {
  it('AC2 REQ-GRM-008 a wrong SE01 is ENVELOPE_INVALID with segment number and byte offset', () => {
    const text = demoInterchange().replace('SE*5*', 'SE*6*');
    const issues = envelopeIssues(parse(text).issues);
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'envelope.countMismatch',
        recordId: 'SE',
        segment: 7,
        offset: offsetOf(text, 'SE*'),
      }),
    ]);
  });

  it('AC2 REQ-GRM-008 a wrong GE01 is ENVELOPE_INVALID with segment number and byte offset', () => {
    const text = demoInterchange([[1, 2]]).replace('GE*2*', 'GE*3*');
    expect(envelopeIssues(parse(text).issues)).toEqual([
      expect.objectContaining({
        recordId: 'GE',
        segment: 13,
        offset: offsetOf(text, 'GE*'),
        nodePath: 'GE[1]',
      }),
    ]);
  });

  it('AC2 REQ-GRM-008 a wrong IEA01 is ENVELOPE_INVALID with segment number and byte offset', () => {
    const text = demoInterchange([[1], [2]]).replace('IEA*2*', 'IEA*1*');
    expect(envelopeIssues(parse(text).issues)).toEqual([
      expect.objectContaining({ recordId: 'IEA', segment: 16, offset: offsetOf(text, 'IEA*') }),
    ]);
    const blank = demoInterchange().replace('IEA*1*', 'IEA**');
    expect(envelopeIssues(parse(blank).issues)).toHaveLength(1);
  });

  it('AC3 REQ-GRM-008 mismatched ISA13/IEA02, GS06/GE02 and ST02/SE02 are ENVELOPE_INVALID', () => {
    const cases: Array<[string, string, string]> = [
      ['IEA*1*000000001', 'IEA*1*000000002', 'IEA'],
      ['GE*1*1', 'GE*1*2', 'GE'],
      ['SE*5*0001', 'SE*5*0002', 'SE'],
    ];
    for (const [from, to, tag] of cases) {
      const text = demoInterchange().replace(from, to);
      expect(envelopeIssues(parse(text).issues)).toEqual([
        expect.objectContaining({
          kind: 'envelope.referenceMismatch',
          recordId: tag,
          offset: offsetOf(text, `${tag}*`),
        }),
      ]);
    }
    // Numeric control numbers match by value; ST02 is text and must match exactly.
    expect(parse(demoInterchange().replace('GE*1*1', 'GE*1*0001')).issues).toEqual([]);
    expect(
      envelopeIssues(parse(demoInterchange().replace('SE*5*0001', 'SE*5*1')).issues),
    ).toHaveLength(1);
  });

  it('AC4 REQ-GRM-004 an ISA shorter than its fixed width is ENVELOPE_INVALID without throwing', () => {
    const short = demoInterchange().replace('DEMOSENDER     ', 'DEMOSENDER    ');
    const result = parse(short);
    expect(envelopeIssues(result.issues)).toEqual([
      expect.objectContaining({ recordId: 'ISA', segment: 1, offset: 0, severity: 'error' }),
    ]);
    const truncated = parse(isa().slice(0, 60));
    expect(envelopeIssues(truncated.issues)[0]?.message).toMatch(/shorter than its fixed width/);
  });

  it('AC4 REQ-GRM-008 reports missing trailers and misplaced envelope segments', () => {
    const noTrailers = `${isa()}GS*ZZ*A*B*20261221*1200*1*X*005010~ST*ZZ1*0001~ZHD*D*20261221~`;
    expect(envelopeIssues(parse(noTrailers).issues).map((i) => i.message)).toEqual([
      'Transaction set has no SE trailer',
      'Functional group has no GE trailer',
      'Interchange has no IEA trailer',
    ]);
    const stray = `${isa()}ZHD*D~ST*ZZ1*0001~SE*2*0001~SE*1*0001~GE*1*1~IEA*0*000000001~`;
    expect(envelopeIssues(tokenizeX12(bytes(stray), demoDoc).issues).map((i) => i.message)).toEqual(
      [
        'Segment ZHD is outside a transaction set',
        'Transaction set is outside a functional group',
        'SE without a matching ST',
        'GE without a matching GS',
      ],
    );
    const nested = `${isa()}GS*ZZ*A*B*20261221*1200*1*X*005010~ST*ZZ1*0001~ST*ZZ1*0002~SE*2*0002~GS*ZZ*A*B*20261221*1200*2*X*005010~ST*ZZ1*3~GE*1*2~IEA*2*000000001~`;
    expect(
      envelopeIssues(tokenizeX12(bytes(nested), demoDoc).issues).map((i) => i.message),
    ).toEqual([
      'Transaction set has no SE trailer',
      'Functional group has no GE trailer',
      'Transaction set has no SE trailer',
    ]);
    const openDoc = `${isa()}ST*ZZ1*0001~`;
    expect(
      envelopeIssues(tokenizeX12(bytes(openDoc), demoDoc).issues).map((i) => i.message),
    ).toEqual([
      'Transaction set is outside a functional group',
      'Transaction set has no SE trailer',
      'Interchange has no IEA trailer',
    ]);
    const groupOpen = `${isa()}GS*ZZ*A*B*20261221*1200*1*X*005010~IEA*1*000000001~`;
    expect(
      envelopeIssues(tokenizeX12(bytes(groupOpen), demoDoc).issues).map((i) => i.message),
    ).toEqual(['Functional group has no GE trailer']);
  });

  it('AC5 REQ-PRT-001 two groups and three transaction sets give three exact ST..SE byte ranges', () => {
    const text = demoInterchange([[1, 2], [3]], { usage: 'P' }).replaceAll('~', '~\n');
    const input = bytes(text);
    const result = tokenizeX12(input, demoDoc);
    expect(result.issues).toEqual([]);
    const [interchange] = result.interchanges;
    expect(interchange?.documents).toHaveLength(3);
    interchange?.documents.forEach((doc, i) => {
      const slice = dec.decode(input.subarray(doc.range.start, doc.range.end));
      expect(slice).toBe(`${demoSet(i + 1).join('~\n')}~`);
      expect(doc).toMatchObject({
        messageType: 'ZZ1',
        reference: `000${i + 1}`,
        group: i < 2 ? 0 : 1,
      });
    });
    expect(
      interchange?.groups.map((g) =>
        dec.decode(input.subarray(g.range.start, g.range.end)).slice(0, 3),
      ),
    ).toEqual(['GS*', 'GS*']);
    expect(interchange?.range).toEqual({ start: 0, end: text.trimEnd().length });
    expect(x12EnvelopeInfo(interchange as NonNullable<typeof interchange>)).toEqual({
      senderQualifier: 'ZZ',
      senderId: 'DEMOSENDER',
      receiverQualifier: 'ZZ',
      receiverId: 'DEMORECEIVER',
      controlNumber: '000000001',
      usageIndicator: 'P',
      version: '00501',
      groups: [
        {
          applicationSenderCode: 'DEMOAPP',
          applicationReceiverCode: 'PARTNERAPP',
          controlNumber: '1',
        },
        {
          applicationSenderCode: 'DEMOAPP',
          applicationReceiverCode: 'PARTNERAPP',
          controlNumber: '2',
        },
      ],
      documents: [
        { transactionSetId: 'ZZ1', controlNumber: '0001', group: 0 },
        { transactionSetId: 'ZZ1', controlNumber: '0002', group: 0 },
        { transactionSetId: 'ZZ1', controlNumber: '0003', group: 1 },
      ],
    });
    const parsed = parse(input);
    expect(parsed.interchanges).toHaveLength(1);
  });

  it('AC5 REQ-GRM-008 reads several interchanges and stops at a new ISA before IEA', () => {
    const two = `\uFEFF${demoInterchange()}\r\n${demoInterchange([[2]], { control: '000000002' })}`;
    const result = tokenizeX12(bytes(two), demoDoc);
    expect(result.issues).toEqual([]);
    expect(result.interchanges).toHaveLength(2);
    expect(result.interchanges[1]?.header.segment).toBe(10);
    const cut = demoInterchange().replace('IEA*1*000000001~', '') + demoInterchange();
    const cutResult = tokenizeX12(bytes(cut), demoDoc);
    expect(cutResult.interchanges).toHaveLength(2);
    expect(envelopeIssues(cutResult.issues)).toEqual([
      expect.objectContaining({ message: 'Interchange has no IEA trailer', segment: 9 }),
    ]);
  });

  it('AC5 REQ-GRM-008 leaves envelope records out of the tokens when the grammar structure does not name them', () => {
    const bodyOnly = demoGrammar((doc) => ({
      ...doc,
      structure: [
        { record: 'ST', min: 1, max: 1 },
        { record: 'ZHD', min: 1, max: 1 },
        { group: 'ZLN_LOOP', max: 9999, children: [{ record: 'ZLN', min: 1, max: 1 }] },
        { record: 'ZTT', min: 1, max: 1 },
        { record: 'SE', min: 1, max: 1 },
      ],
    }));
    const result = tokenizeX12(bytes(demoInterchange()), bodyOnly.grammar);
    expect([...result.records].map((r) => r.id)).toEqual(['ST', 'ZHD', 'ZLN', 'ZTT', 'SE']);
    expect(parse(demoInterchange(), bodyOnly).issues).toEqual([]);
  });
});

describe('X12 codec: syntax and limits (WP-109)', () => {
  it('REQ-GRM-004 reports empty input, junk before ISA, bad segment ids and a missing terminator', () => {
    expect(tokenizeX12(bytes('  \n'), demoDoc).issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_SYNTAX',
        message: 'The input holds no X12 interchange',
      }),
    ]);
    expect(tokenizeX12(bytes('HELLO'), demoDoc).issues[0]).toMatchObject({
      code: 'ENVELOPE_INVALID',
      offset: 0,
    });
    const badTag = demoInterchange().replace('ZTT*1~', 'zt*1~');
    const badResult = tokenizeX12(bytes(badTag), demoDoc);
    expect(badResult.issues.map((i) => i.code)).toEqual(['PARSE_SYNTAX', 'ENVELOPE_INVALID']);
    const unterminated = demoInterchange().replace(/~$/, '');
    expect(tokenizeX12(bytes(unterminated), demoDoc).issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_SYNTAX',
        message: 'Segment 9 has no segment terminator',
      }),
    ]);
    expect(tokenizeX12(bytes(`${demoInterchange()}   `), demoDoc).issues).toEqual([]);
  });

  it('REQ-GRM-009 decodes non-ASCII segments with the grammar charset and reports undefined bytes', () => {
    const latin = demoGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, charset: 'ISO-8859-1' },
    }));
    const text = demoInterchange().replace('DEMO-1', 'D\u00c9MO-1');
    const input = Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
    expect(
      [...tokenizeX12(input, latin.grammar).records].find((r) => r.id === 'ZHD')?.fields.ZHD01,
    ).toBe('D\u00c9MO-1');
    const basic = tokenizeX12(
      input,
      demoGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset: 'X12-BASIC' } })).grammar,
    );
    expect(basic.issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', segment: 4 });
  });

  it('untrusted input: REQ-GRM-004 bounds segment and element sizes', () => {
    const long = demoInterchange().replace('ZTT*1', `ZTT*${'9'.repeat(MAX_X12_SEGMENT_BYTES + 1)}`);
    expect(tokenizeX12(bytes(long), demoDoc).issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_SYNTAX',
        message: `Segment 6 is longer than ${MAX_X12_SEGMENT_BYTES} bytes`,
      }),
    ]);
    const wide = demoInterchange().replace(
      'ZTT*1',
      `ZTT*${'9'.repeat(MAX_X12_ELEMENT_LENGTH + 1)}`,
    );
    expect(tokenizeX12(bytes(wide), demoDoc).issues[0]).toMatchObject({
      code: 'PARSE_SYNTAX',
      segment: 6,
    });
  });

  it('untrusted input: REQ-GRM-004 stops at the tree contract node limit', () => {
    const body = 'ZZZ~'.repeat(1_000_001);
    const result = tokenizeX12(
      bytes(`${isa()}GS*ZZ*A*B*20261221*1200*1*X*005010~ST*ZZ1*0001~${body}`),
      { ...demoDoc, structure: [{ record: 'ST' }, { record: 'ZZZ', max: 2_000_000 }] },
    );
    let count = 0;
    for (const _ of result.records) count++;
    // The root and 999,999 records (ST and ZZZ, no groups) fill the tree contract cap exactly.
    expect(count).toBe(999_999);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        message: expect.stringContaining('makes the tree hold more than 1000000 nodes'),
      }),
    ]);
  });

  it('REQ-GRM-004 keys undefined elements and components by position', () => {
    const text = demoInterchange().replace('ZTT*1~', 'ZTT*1*A:B*X~ZXX*1*P::Q~');
    const records = [...tokenizeX12(bytes(text), demoDoc).records];
    expect(records.find((r) => r.id === 'ZTT')?.fields).toEqual({
      ZTT01: '1',
      ZTT02: { '01': 'A', '02': 'B' },
      ZTT03: 'X',
    });
    expect(records.find((r) => r.id === 'ZXX')?.fields).toEqual({
      ZXX01: '1',
      ZXX02: { '01': 'P', '03': 'Q' },
    });
  });
});

describe('X12 codec: writer (WP-109)', () => {
  const settings: X12EnvelopeSettings = {
    editype: 'x12',
    authorizationQualifier: '00',
    authorizationInformation: 'NONE',
    securityQualifier: '00',
    securityInformation: 'NONE',
    senderQualifier: 'ZZ',
    senderId: 'DEMOSENDER',
    receiverQualifier: 'ZZ',
    receiverId: 'DEMORECEIVER',
    repetitionSeparator: '^',
    version: '00501',
    acknowledgementRequested: false,
    separators: { element: '*', component: ':', segment: '~' },
    applicationSenderCode: 'DEMOAPP',
    applicationReceiverCode: 'PARTNERAPP',
    gsVersion: '005010',
  };
  const doc = (n: number): Node => ({
    rec: 'TRANSACTION_SET',
    f: {},
    c: [
      { rec: 'ST', f: { ST01: 'ZZ1', ST02: 'XXXX' } },
      { rec: 'ZHD', f: { ZHD01: `DEMO-${n}`, ZHD02: '20261221' } },
      {
        rec: 'ZLN_LOOP',
        f: {},
        c: [{ rec: 'ZLN', f: { ZLN01: '1', ZLN02: { 'ZLN02-01': 'SKU' }, ZLN03: '3' } }],
      },
      { rec: 'ZTT', f: { ZTT01: '1' } },
      { rec: 'SE', f: {} },
    ],
  });
  const input = (test: boolean): X12InterchangeInput => ({
    settings,
    test,
    controlNumber: '42',
    date: '20261221',
    time: '0930',
    groups: [
      {
        functionalId: 'ZZ',
        controlNumber: '7',
        documents: [
          { tree: doc(1), controlNumber: '0001' },
          { tree: doc(2), controlNumber: '0002' },
        ],
      },
    ],
  });

  it('AC6 REQ-ENV-001 REQ-ENV-003 REQ-GRM-010 writes a fixed-width ISA and fills the counts', () => {
    const written = writeX12Interchange(input(true), demoDoc);
    expect(written.issues).toEqual([]);
    const text = dec.decode(written.bytes);
    const segments = text.split('~');
    expect(segments[0]).toBe(
      'ISA*00*NONE      *00*NONE      *ZZ*DEMOSENDER     *ZZ*DEMORECEIVER   *261221*0930*^*00501*000000042*0*T*:',
    );
    expect(`${segments[0]}~`).toHaveLength(ISA_LENGTH);
    expect(segments.slice(1)).toEqual([
      'GS*ZZ*DEMOAPP*PARTNERAPP*20261221*0930*7*X*005010',
      'ST*ZZ1*0001',
      'ZHD*DEMO-1*20261221',
      'ZLN*1*SKU*3',
      'ZTT*1',
      'SE*5*0001',
      'ST*ZZ1*0002',
      'ZHD*DEMO-2*20261221',
      'ZLN*1*SKU*3',
      'ZTT*1',
      'SE*5*0002',
      'GE*2*7',
      'IEA*1*000000042',
      '',
    ]);
    expect(dec.decode(writeX12Interchange(input(false), demoDoc).bytes)).toContain('*0*P*:~');
    const parsed = parse(written.bytes);
    expect(parsed.issues).toEqual([]);
  });

  it('AC6 REQ-ENV-001 validates settings and requires ST..SE documents', () => {
    expect(() =>
      writeX12Interchange({ ...input(true), settings: { ...settings, senderId: '' } }, demoDoc),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    const bare = writeX12Interchange(
      {
        ...input(true),
        groups: [
          {
            functionalId: 'ZZ',
            controlNumber: '1',
            responsibleAgency: 'X',
            documents: [{ tree: { rec: 'X', f: {}, c: [{ rec: 'ZTT', f: { ZTT01: '1' } }] } }],
          },
        ],
      },
      demoDoc,
    );
    expect(bare.issues).toEqual([
      expect.objectContaining({
        code: 'ENVELOPE_INVALID',
        message: 'Document groups[0].documents[0] must run from ST to SE',
      }),
    ]);
    const kept = writeX12Interchange(
      {
        ...input(true),
        groups: [{ functionalId: 'ZZ', controlNumber: '1', documents: [{ tree: doc(3) }] }],
      },
      demoDoc,
    );
    expect(dec.decode(kept.bytes)).toContain('ST*ZZ1*XXXX~');
    expect(dec.decode(kept.bytes)).toContain('SE*5*XXXX~');
  });

  it('AC6 REQ-ENV-003 reports an ISA13 over nine digits and ISA fields over their width', () => {
    const tooLong = writeX12Interchange({ ...input(true), controlNumber: '1234567890' }, demoDoc);
    expect(tooLong.issues).toEqual([
      expect.objectContaining({ code: 'FIELD_INVALID', field: 'ISA13' }),
    ]);
    const tree: Node = {
      rec: 'ZZ_DEMO_ORDER',
      f: {},
      c: [{ rec: 'ISA', f: { ISA01: '000', ISA12: '00401' } }],
    };
    const written = x12Codec.write(tree, grammar);
    expect(written.issues.map((i) => i.field)).toEqual(['ISA01', 'ISA13']);
    expect(dec.decode(written.bytes)).toContain('*U*00401*');
  });

  it('AC6 REQ-GRM-010 omits trailing empty elements and components and fills trailers in a plain tree', () => {
    const tree: Node = {
      rec: 'ZZ_DEMO_ORDER',
      f: {},
      c: [
        { rec: 'ST', f: { ST01: 'ZZ1', ST02: '0009' } },
        { rec: 'ZHD', f: { ZHD01: 'D', ZHD03: '' } },
        { rec: 'ZLN', f: { ZLN01: '1', ZLN02: { 'ZLN02-02': 'REF', 'ZLN02-01': '' } } },
        { rec: 'ZXX', f: { ZXX03: ['A', 'B'], ZXX02: { '02': 'Q' } } },
        { rec: 'SE', f: { SE01: '99', SE02: 'x' } },
      ],
    };
    const written = createX12Codec({ separators: { element: '|' } }).write(tree, grammar);
    expect(written.issues).toEqual([]);
    expect(dec.decode(written.bytes)).toBe('ST|ZZ1|0009~ZHD|D~ZLN|1|:REF~ZXX||:Q|A^B~SE|5|0009~');
  });

  it('REQ-GRM-009 a value with a separator or outside the X12 character set is FIELD_INVALID', () => {
    const basic = demoGrammar((d) => ({ ...d, syntax: { ...d.syntax, charset: 'X12-BASIC' } }));
    const tree: Node = {
      rec: 'ZZ_DEMO_ORDER',
      f: {},
      c: [
        { rec: 'ZHD', f: { ZHD01: 'a*b', ZHD02: 'lower' } },
        { rec: 'ZLN', f: { ZLN01: '1', ZLN02: { 'ZLN02-01': 'S~K', BAD: 'x' }, ZLN03: ['1:2'] } },
        { rec: 'ZTT', f: { NOPE: '1' } },
      ],
    };
    const written = x12Codec.write(tree, basic);
    expect(written.issues.map((i) => [i.code, i.field])).toEqual([
      ['FIELD_INVALID', 'NOPE'],
      ['FIELD_INVALID', 'ZHD01'],
      ['FIELD_INVALID', 'ZHD02'],
      ['FIELD_INVALID', 'ZLN02.ZLN02-01'],
      ['FIELD_INVALID', 'ZLN02.BAD'],
    ]);
    expect(written.issues.every((i) => !i.message.includes('lower'))).toBe(true);
  });
});

describe('X12 codec: round trip and registry (WP-109)', () => {
  it('AC7 REQ-GRM-006 canonical input is byte-equal after parse and serialize', () => {
    for (const text of [demoInterchange(), demoInterchange([[1, 2], [3]])]) {
      const parsed = parse(text);
      expect(hasErrors(parsed.issues)).toBe(false);
      const written = serializeDocument(parsed.tree, grammar, { registry });
      expect(written.issues).toEqual([]);
      expect(dec.decode(written.bytes)).toBe(text);
    }
  });

  it('AC7 REQ-GRM-006 non-canonical input is semantically equal after a round trip', () => {
    const text = withSeparators(demoInterchange([[1, 2]]), {
      element: '|',
      component: '>',
      segment: '\n',
      repetition: '{',
    });
    const parsed = parse(text);
    const written = serializeDocument(parsed.tree, grammar, { registry });
    const again = parse(written.bytes);
    expect(again.issues).toEqual([]);
    expect(
      treeEquals(withoutSeparatorFields(again.tree), withoutSeparatorFields(parsed.tree)),
    ).toBe(true);
  });

  it('REQ-GRM-014 createCodecRegistry registers the x12 codec', () => {
    expect(createCodecRegistry().get('x12').editype).toBe('x12');
    expect(createX12Codec().editype).toBe('x12');
  });

  it('REQ-GRM-014 createCodecRegistry keeps every edi-core codec next to x12', () => {
    const registry = createCodecRegistry();
    for (const editype of ['json', 'csv', 'fixed', 'x12', 'xml']) {
      expect(registry.get(editype).editype).toBe(editype);
    }
  });
});
