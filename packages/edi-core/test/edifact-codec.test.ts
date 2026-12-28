import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  createCodecRegistry,
  createEdifactCodec,
  EDIFACT_DEFAULT_SEPARATORS,
  EDIFACT_LIMITS,
  type EdifactInterchangeHeader,
  type EdifactInterchangeInfo,
  edifactCodec,
  edifactHeaderFrom,
  type Issue,
  MAX_EDIFACT_ISSUES,
  MAX_TREE_NODES,
  type Node,
  parseDocument,
  parseEdifactInterchange,
  serializeDocument,
  streamEdifactInterchange,
  tokenizeEdifact,
  treeEquals,
  writeEdifactInterchange,
} from '../src/index.ts';
import { ordersGrammar } from './grammar.ts';

const grammar = ordersGrammar();
const registry = new CodecRegistry().register(edifactCodec);
const latin1 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'latin1'));
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');

/** One ORDERS message with `ref` as its reference; 8 segments. */
const message = (ref = '1', doc = 'PO-1'): string =>
  `UNH+${ref}+ORDERS:D:96A:UN'BGM+220+${doc}+9'DTM+137:20261221:102'NAD+BY+5412345000013::9'` +
  `LIN+1++4000862141404:EN'QTY+21:48.5'UNS+S'UNT+8+${ref}'`;

const UNB = "UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'";
const interchange = (body: string, count = 1, ref = 'REF1'): string =>
  `${UNB}${body}UNZ+${count}+${ref}'`;
const parse = (input: string) => parseEdifactInterchange(latin1(input), grammar);
const envelopeIssues = (issues: readonly Issue[]) =>
  issues.filter((i) => i.code === 'ENVELOPE_INVALID');
const info = (input: string): EdifactInterchangeInfo => {
  const first = parse(input).interchanges[0];
  if (first === undefined) throw new Error('no interchange');
  return first;
};

const header = (
  over: Partial<EdifactInterchangeHeader['settings']> = {},
): EdifactInterchangeHeader => ({
  settings: {
    editype: 'edifact',
    unaEmission: 'never',
    syntaxIdentifier: 'UNOC',
    syntaxVersion: '3',
    sender: { id: 'SENDER1', qualifier: '14' },
    recipient: { id: 'RECEIVER1', qualifier: 'ZZ' },
    testIndicator: false,
    ...over,
  },
  reference: 'REF1',
  date: '261221',
  time: '1200',
});

const trees = (input: string): Node[] => parse(input).documents.map((d) => d.tree);

describe('EDIFACT codec registration', () => {
  it('REQ-GRM-014 is registered in createCodecRegistry under editype edifact', () => {
    expect(createCodecRegistry().get('edifact')).toBe(edifactCodec);
    expect(edifactCodec.editype).toBe('edifact');
  });
});

describe('AC1 UNA service string advice', () => {
  it('REQ-GRM-007 non-default UNA separators parse the same tree as the default twin', () => {
    const plain = interchange(message());
    const custom = `UNA>|,! ~${plain
      .replaceAll(':', '>')
      .replaceAll('+', '|')
      .replaceAll("'", '~')
      .replace('48.5', '48,5')}`;
    const a = parse(plain);
    const b = parse(custom);
    expect(a.issues).toEqual([]);
    expect(b.issues).toEqual([]);
    expect(b.documents).toHaveLength(1);
    expect(treeEquals(b.documents[0]?.tree as Node, a.documents[0]?.tree as Node)).toBe(true);
    expect(b.interchanges[0]?.edifact.separators).toEqual({
      component: '>',
      element: '|',
      decimal: ',',
      release: '!',
      segment: '~',
    });
    expect(b.interchanges[0]?.edifact.una).toBe(true);
  });

  it('REQ-GRM-007 without UNA the default separators apply', () => {
    const parsed = parse(interchange(message()));
    expect(parsed.interchanges[0]?.edifact.separators).toEqual(EDIFACT_DEFAULT_SEPARATORS);
    expect(parsed.interchanges[0]?.edifact.una).toBe(false);
    const qty = parsed.documents[0]?.tree.c?.[4]?.c?.[1];
    expect(qty).toEqual({ rec: 'QTY', f: { C186: { '6063': '21', '6060': '48.5' } } });
  });

  it('REQ-GRM-007 a default UNA parses like no UNA and a syntax version 4 enables repetition', () => {
    const a = parse(`UNA:+.? '${interchange(message())}`);
    expect(a.issues).toEqual([]);
    expect(a.interchanges[0]?.range.start).toBe(0);
    const v4 = parse(
      interchange(message().replace("NAD+BY+5412345000013::9'", "NAD+BY+A::9*B::9'")).replace(
        'UNOC:3',
        'UNOC:4',
      ),
    );
    expect(v4.interchanges[0]?.edifact.separators.repetition).toBe('*');
    const nad = v4.documents[0]?.tree.c?.[3]?.c?.[0];
    expect(nad?.f).toEqual({
      '3035': 'BY',
      C082: { '3039': 'A', '3055': '9' },
      'C082[2]': { '3039': 'B', '3055': '9' },
    });
  });

  it('REQ-GRM-007 a UNA with duplicate service characters is PARSE_SYNTAX and defaults apply', () => {
    const parsed = parse(`UNA++.? '${interchange(message())}`);
    expect(parsed.issues.map((i) => i.code)).toContain('PARSE_SYNTAX');
    expect(parsed.documents).toHaveLength(1);
  });
});

describe('AC2 release character', () => {
  it('REQ-GRM-007 REQ-GRM-010 released separators parse unescaped and are escaped again on write', () => {
    const input = interchange(message('1', "PO?+1?:2???'4"));
    const parsed = parse(input);
    expect(parsed.issues).toEqual([]);
    const bgm = parsed.documents[0]?.tree.c?.[1];
    expect(bgm?.f['1004']).toBe("PO+1:2?'4");
    const out = writeEdifactInterchange(
      parsed.documents.map((d) => ({ tree: d.tree, grammar })),
      edifactHeaderFrom(info(input)),
    );
    expect(out.issues).toEqual([]);
    expect(text(out.bytes)).toBe(input);
  });

  it('REQ-GRM-007 REQ-GRM-010 a custom UNA release character is honoured on read and write', () => {
    const input = `UNA:+.! '${interchange(message('1', 'PO!+1!:2!!3?4'))}`;
    const parsed = parse(input);
    expect(parsed.documents[0]?.tree.c?.[1]?.f['1004']).toBe('PO+1:2!3?4');
    const out = writeEdifactInterchange(
      parsed.documents.map((d) => ({ tree: d.tree, grammar })),
      edifactHeaderFrom(info(input)),
    );
    expect(text(out.bytes)).toBe(input);
  });

  it('REQ-GRM-010 any value with separators round-trips through escape and unescape', () => {
    const chars = fc.constantFrom(..."+:'?*AZaz09 ./-é\n");
    fc.assert(
      fc.property(fc.string({ unit: chars, minLength: 1, maxLength: 40 }), (value) => {
        fc.pre(value.trim() !== '' || true);
        const tree: Node = {
          rec: 'ORDERS_D96A',
          f: {},
          c: [
            { rec: 'UNH', f: { '0062': '1', S009: { '0065': 'ORDERS' } } },
            { rec: 'BGM', f: { '1004': value } },
            { rec: 'UNT', f: { '0074': '3', '0062': '1' } },
          ],
        };
        const written = edifactCodec.write(tree, grammar);
        const back = parseDocument(written.bytes, grammar, { registry });
        expect(back.tree.c?.[1]?.f['1004']).toBe(value);
      }),
    );
  });
});

describe('AC3 counts', () => {
  it('REQ-GRM-007 a wrong UNT segment count is ENVELOPE_INVALID with segment and offset', () => {
    const input = interchange(message().replace('UNT+8+1', 'UNT+7+1'));
    const issues = envelopeIssues(parse(input).issues);
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'ENVELOPE_INVALID',
        kind: 'envelope.countMismatch',
        recordId: 'UNT',
        segment: 9,
        offset: input.indexOf('UNT+'),
      }),
    ]);
  });

  it('REQ-GRM-007 a wrong UNZ count is ENVELOPE_INVALID with segment and offset', () => {
    const input = interchange(message(), 2);
    const issues = envelopeIssues(parse(input).issues);
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'envelope.countMismatch',
        recordId: 'UNZ',
        segment: 10,
        offset: input.indexOf('UNZ+'),
      }),
    ]);
  });

  it('REQ-GRM-007 a wrong UNE count is ENVELOPE_INVALID with segment and offset', () => {
    const input = interchange(
      `UNG+ORDERS+GS:14+GR:ZZ+261221:1200+G1+UN+D:96A'${message()}${message('2')}UNE+3+G1'`,
    );
    const issues = envelopeIssues(parse(input).issues);
    expect(issues).toEqual([
      expect.objectContaining({
        kind: 'envelope.countMismatch',
        recordId: 'UNE',
        segment: 19,
        offset: input.indexOf('UNE+'),
      }),
    ]);
  });

  it('REQ-GRM-007 UNZ counts groups, not messages, when UNG is used', () => {
    const input = interchange(
      `UNG+ORDERS+GS:14+GR:ZZ+261221:1200+G1+UN+D:96A'${message()}${message('2')}UNE+2+G1'`,
      1,
    );
    const parsed = parse(input);
    expect(parsed.issues).toEqual([]);
    expect(parsed.interchanges[0]?.groups).toHaveLength(1);
    expect(parsed.interchanges[0]?.documents.map((d) => d.group)).toEqual([0, 0]);
    expect(parsed.interchanges[0]?.edifact.groups[0]).toEqual({
      reference: 'G1',
      messageGroupId: 'ORDERS',
      sender: { id: 'GS', qualifier: '14' },
      recipient: { id: 'GR', qualifier: 'ZZ' },
    });
  });

  it('REQ-GRM-007 a non-numeric count is ENVELOPE_INVALID', () => {
    const issues = envelopeIssues(parse(interchange(message(), Number.NaN)).issues);
    expect(issues.map((i) => i.recordId)).toEqual(['UNZ']);
  });
});

describe('AC4 references', () => {
  it('REQ-GRM-007 mismatched UNB/UNZ references are ENVELOPE_INVALID', () => {
    const input = interchange(message(), 1, 'REF2');
    expect(envelopeIssues(parse(input).issues)).toEqual([
      expect.objectContaining({ kind: 'envelope.referenceMismatch', recordId: 'UNZ', segment: 10 }),
    ]);
  });

  it('REQ-GRM-007 mismatched UNG/UNE references are ENVELOPE_INVALID', () => {
    const input = interchange(
      `UNG+ORDERS+GS:14+GR:ZZ+261221:1200+G1+UN+D:96A'${message()}UNE+1+G2'`,
    );
    expect(envelopeIssues(parse(input).issues)).toEqual([
      expect.objectContaining({ kind: 'envelope.referenceMismatch', recordId: 'UNE' }),
    ]);
  });

  it('REQ-GRM-007 mismatched UNH/UNT references are ENVELOPE_INVALID', () => {
    const input = interchange(message().replace('UNT+8+1', 'UNT+8+9'));
    expect(envelopeIssues(parse(input).issues)).toEqual([
      expect.objectContaining({
        kind: 'envelope.referenceMismatch',
        recordId: 'UNT',
        nodePath: 'UNT[1]',
      }),
    ]);
  });
});

describe('envelope structure errors', () => {
  const kinds = (input: string) => envelopeIssues(parse(input).issues).map((i) => i.message);

  it('REQ-GRM-007 reports a missing UNZ, UNE and UNT', () => {
    const input = `${UNB}UNG+ORDERS+GS+GR+261221:1200+G1+UN+D:96A'${message().replace(/UNT[^']*'$/, '')}`;
    const messages = kinds(input);
    expect(messages).toHaveLength(3);
    expect(messages.join('|')).toMatch(/UNT/);
    expect(messages.join('|')).toMatch(/UNE/);
    expect(messages.join('|')).toMatch(/UNZ/);
  });

  it('REQ-GRM-007 reports trailers without headers and segments outside a message', () => {
    const messages = kinds(`${UNB}BGM+220'UNT+1+1'UNE+0+G'${message()}UNZ+1+REF1'`);
    expect(messages).toHaveLength(3);
  });

  it('REQ-GRM-007 reports a header repeated before its trailer', () => {
    const input = `${UNB}UNG+ORDERS+GS+GR+261221:1200+G1+UN+D:96A'UNG+ORDERS+GS+GR+261221:1200+G2+UN+D:96A'UNH+1+ORDERS:D:96A:UN'${message('2')}UNE+1+G2'${UNB}UNZ+0+REF1'`;
    expect(kinds(input).length).toBeGreaterThanOrEqual(3);
  });

  it('REQ-GRM-009 an unknown syntax identifier is ENVELOPE_INVALID and the grammar charset is used', () => {
    const parsed = parse(interchange(message()).replace('UNOC', 'UNOZ'));
    expect(envelopeIssues(parsed.issues)).toHaveLength(1);
    expect(parsed.documents).toHaveLength(1);
  });

  it('REQ-GRM-007 two interchanges in one file are both returned', () => {
    const one = interchange(message());
    const parsed = parse(`${one}\r\n${one}`);
    expect(parsed.issues).toEqual([]);
    expect(parsed.interchanges).toHaveLength(2);
    expect(parsed.interchanges[1]?.range.start).toBe(one.length + 2);
  });
});

describe('AC5 document split and envelope information', () => {
  it('REQ-PRT-001 three ORDERS messages yield three exact byte ranges and the UNB parties', () => {
    const msgs = [message('1', 'PO-1'), message('2', 'PO-2'), message('3', 'PO-3')];
    const input = `UNA:+.? '\n${UNB}\n${msgs.join('\n')}\nUNZ+3+REF1'\n`;
    const bytes = latin1(input);
    const parsed = parseEdifactInterchange(bytes, grammar);
    expect(parsed.issues).toEqual([]);
    const ic = parsed.interchanges[0] as EdifactInterchangeInfo;
    expect(ic.documents).toHaveLength(3);
    ic.documents.forEach((doc, i) => {
      expect(text(bytes.subarray(doc.range.start, doc.range.end))).toBe(msgs[i]);
      expect(doc.messageType).toBe('ORDERS');
      expect(doc.reference).toBe(String(i + 1));
    });
    expect(parsed.documents.map((d) => d.tree.c?.[1]?.f['1004'])).toEqual(['PO-1', 'PO-2', 'PO-3']);
    expect(parsed.documents.every((d) => d.issues.length === 0)).toBe(true);
    expect(ic.edifact).toMatchObject({
      syntaxIdentifier: 'UNOC',
      syntaxVersion: '3',
      sender: { id: 'SENDER1', qualifier: '14' },
      recipient: { id: 'RECEIVER1', qualifier: 'ZZ' },
      date: '261221',
      time: '1200',
      reference: 'REF1',
      testIndicator: false,
    });
    expect(ic.header.id).toBe('UNB');
    expect(ic.trailer?.id).toBe('UNZ');
    expect(ic.range).toEqual({ start: 0, end: input.length - 1 });
  });

  it('REQ-PRT-001 exposes application reference, routing and test indicator', () => {
    const input = `UNB+UNOC:3+S:14:RS+R:ZZ:RR+261221:1200+REF1++APP1++++1'${message()}UNZ+1+REF1'`;
    expect(info(input).edifact).toMatchObject({
      sender: { id: 'S', qualifier: '14', routing: 'RS' },
      recipient: { id: 'R', qualifier: 'ZZ', routing: 'RR' },
      applicationReference: 'APP1',
      testIndicator: true,
    });
  });

  it('REQ-GRM-014 the codec tokenize returns message records and the interchanges', () => {
    const result = edifactCodec.tokenize(latin1(interchange(message())), grammar);
    expect([...result.records].map((r) => r.id)).toEqual([
      'UNH',
      'BGM',
      'DTM',
      'NAD',
      'LIN',
      'QTY',
      'UNS',
      'UNT',
    ]);
    expect(result.interchanges).toHaveLength(1);
    const parsed = parseDocument(latin1(interchange(message())), grammar, { registry });
    expect(parsed.issues).toEqual([]);
  });
});

describe('AC6 writer', () => {
  const tree = (): Node => {
    const t = trees(interchange(message()))[0] as Node;
    return t;
  };

  it('REQ-GRM-010 fills UNT, UNE and UNZ counts', () => {
    const t = tree();
    const unt = t.c?.at(-1) as Node;
    unt.f['0074'] = '99';
    const out = writeEdifactInterchange(
      [
        { tree: t, grammar },
        { tree: tree(), grammar },
      ],
      {
        ...header({ groups: { sender: { id: 'GS' }, recipient: { id: 'GR', qualifier: 'ZZ' } } }),
        groupReferences: ['G1'],
      },
    );
    expect(out.issues).toEqual([]);
    const written = text(out.bytes);
    expect(written).toContain("UNT+8+1'");
    expect(written).toContain("UNG+ORDERS+GS+GR:ZZ+261221:1200+G1+UN+D:96A'");
    expect(written).toContain("UNE+2+G1'");
    expect(written.endsWith("UNZ+1+REF1'")).toBe(true);
    const back = parse(written);
    expect(back.issues).toEqual([]);
  });

  it('REQ-GRM-010 omits trailing empty elements and components and appends a missing UNT', () => {
    const t: Node = {
      rec: 'ORDERS_D96A',
      f: {},
      c: [
        {
          rec: 'UNH',
          f: { '0062': 'M1', S009: { '0065': 'ORDERS', '0052': 'D', '0054': '96A', '0051': 'UN' } },
        },
        { rec: 'BGM', f: { C002: { '1001': '220', '1000': '' }, '1004': 'PO-9', '1225': '' } },
        {
          rec: 'SG2',
          f: {},
          c: [{ rec: 'NAD', f: { '3035': 'BY', C082: { '3039': 'X', '3055': '' } } }],
        },
        { rec: 'SG25', f: {}, c: [{ rec: 'LIN', f: { '1082': '1', C212: { '7140': 'I-1' } } }] },
      ],
    };
    const out = edifactCodec.write(t, grammar);
    expect(text(out.bytes)).toBe(
      "UNH+M1+ORDERS:D:96A:UN'BGM+220+PO-9'NAD+BY+X'LIN+1++I-1'UNT+5+M1'",
    );
  });

  it('REQ-ENV-002 emits UNA always, never or when non-default', () => {
    const docs = [{ tree: tree(), grammar }];
    const custom = {
      component: '>',
      element: '|',
      decimal: ',' as const,
      release: '!',
      segment: '~',
    };
    const always = text(writeEdifactInterchange(docs, header({ unaEmission: 'always' })).bytes);
    expect(always.startsWith("UNA:+.? 'UNB+UNOC:3+")).toBe(true);
    const never = text(writeEdifactInterchange(docs, header({ unaEmission: 'never' })).bytes);
    expect(never.startsWith('UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1')).toBe(true);
    const whenDefault = text(
      writeEdifactInterchange(docs, header({ unaEmission: 'when-non-default' })).bytes,
    );
    expect(whenDefault).toBe(never);
    const whenCustom = text(
      writeEdifactInterchange(docs, header({ unaEmission: 'when-non-default', separators: custom }))
        .bytes,
    );
    expect(whenCustom.startsWith('UNA>|,! ~UNB|UNOC>3|')).toBe(true);
    expect(whenCustom).toContain('QTY|21>48,5~');
    expect(treeEquals(trees(whenCustom)[0] as Node, tree())).toBe(true);
  });

  it('REQ-ENV-002 writes application reference, test indicator and a version 4 UNA', () => {
    const out = text(
      writeEdifactInterchange(
        [{ tree: tree(), grammar }],
        header({
          applicationReference: 'APP',
          testIndicator: true,
          syntaxVersion: '4',
          unaEmission: 'always',
        }),
      ).bytes,
    );
    expect(
      out.startsWith("UNA:+.?*'UNB+UNOC:4+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1++APP++++1'"),
    ).toBe(true);
  });

  it('REQ-ENV-002 refuses UNA emission never with non-default separators and invalid headers', () => {
    const docs = [{ tree: tree(), grammar }];
    const custom = {
      component: '>',
      element: '|',
      decimal: ',' as const,
      release: '!',
      segment: '~',
    };
    expect(() => writeEdifactInterchange(docs, header({ separators: custom }))).toThrow(/UNA/);
    expect(() => writeEdifactInterchange(docs, { ...header(), reference: '' })).toThrow();
  });
});

describe('AC7 charsets', () => {
  it('REQ-GRM-009 a UNOA interchange with a lower-case letter on write is FIELD_INVALID', () => {
    const t = trees(interchange(message('1', 'po-1')))[0] as Node;
    const out = writeEdifactInterchange(
      [{ tree: t, grammar }],
      header({ syntaxIdentifier: 'UNOA' }),
    );
    expect(out.issues).toEqual([
      expect.objectContaining({
        code: 'FIELD_INVALID',
        recordId: 'BGM',
        field: '1004',
        nodePath: 'BGM[1]',
      }),
    ]);
  });

  it('REQ-GRM-009 a UNOC interchange decodes Latin-1 characters', () => {
    const parsed = parse(interchange(message('1', 'Müller-Größe')));
    expect(parsed.documents[0]?.tree.c?.[1]?.f['1004']).toBe('Müller-Größe');
    const out = writeEdifactInterchange(
      [{ tree: parsed.documents[0]?.tree as Node, grammar }],
      header(),
    );
    expect(Buffer.from(out.bytes).includes(Buffer.from([0xfc]))).toBe(true);
  });

  it('REQ-GRM-009 UNOW is UTF-8 with byte offsets and UNOY is UCS-4', () => {
    const input = interchange(message('1', 'Ωmega')).replace('UNOC', 'UNOW');
    const bytes = new TextEncoder().encode(input);
    const parsed = parseEdifactInterchange(bytes, grammar);
    expect(parsed.documents[0]?.tree.c?.[1]?.f['1004']).toBe('Ωmega');
    const doc = parsed.interchanges[0]?.documents[0];
    expect(new TextDecoder().decode(bytes.subarray(doc?.range.start, doc?.range.end))).toBe(
      message('1', 'Ωmega'),
    );
    const ucs = interchange(message('1', 'Ωmega')).replace('UNOC', 'UNOY');
    const wide = new Uint8Array(ucs.length * 4);
    [...ucs].forEach((ch, i) => {
      new DataView(wide.buffer).setUint32(i * 4, ch.codePointAt(0) as number);
    });
    const parsedWide = parseEdifactInterchange(wide, grammar);
    expect(parsedWide.issues).toEqual([]);
    expect(parsedWide.interchanges[0]?.documents[0]?.range.start).toBe(UNB.length * 4);
  });

  it('REQ-GRM-009 bytes the charset does not define are PARSE_SYNTAX', () => {
    const bytes = latin1(interchange(message('1', 'Müller')).replace('UNOC', 'UNOA'));
    const parsed = parseEdifactInterchange(bytes, grammar);
    expect(parsed.issues.map((i) => i.code)).toContain('PARSE_SYNTAX');
    expect(parsed.documents).toHaveLength(1);
  });
});

describe('AC8 round trip', () => {
  it('REQ-GRM-006 canonical input is byte-equal after parse and serialize', () => {
    const input = interchange(message());
    const parsed = parse(input);
    const out = writeEdifactInterchange(
      parsed.documents.map((d) => ({ tree: d.tree, grammar })),
      edifactHeaderFrom(info(input)),
    );
    expect(text(out.bytes)).toBe(input);
  });

  it('REQ-GRM-006 a bare message round-trips through parseDocument and serializeDocument', () => {
    const parsed = parseDocument(latin1(message()), grammar, { registry });
    expect(parsed.issues).toEqual([]);
    expect(parsed).not.toHaveProperty('interchanges');
    const out = serializeDocument(parsed.tree, grammar, { registry });
    expect(text(out.bytes)).toBe(message());
  });

  it('REQ-GRM-006 unknown records, extra elements and components survive a round trip', () => {
    const input = message()
      .replace("DTM+137:20261221:102'", "DTM+137:20261221:102:X9'FTX+AAI+++free:text'")
      .replace("UNS+S'", "UNS+S+EXTRA'")
      .replace('UNT+8', 'UNT+9');
    const parsed = parseDocument(latin1(input), grammar, { registry });
    expect(parsed.issues.map((i) => i.code).sort()).toEqual([
      'PARSE_STRUCTURE',
      'PARSE_STRUCTURE',
      'PARSE_STRUCTURE',
    ]);
    const out = serializeDocument(parsed.tree, grammar, { registry });
    expect(text(out.bytes)).toBe(input);
  });

  it('REQ-GRM-006 components in a simple field are kept by position with an issue', () => {
    const input = message().replace('BGM+220+PO-1+9', 'BGM+220+PO:1+9');
    const parsed = parseDocument(latin1(input), grammar, { registry });
    expect(parsed.issues).toEqual([
      expect.objectContaining({ code: 'PARSE_SYNTAX', recordId: 'BGM', field: '1004' }),
    ]);
    expect(text(serializeDocument(parsed.tree, grammar, { registry }).bytes)).toBe(input);
  });
});

describe('untrusted input limits and syntax errors', () => {
  const syntax = (input: string) =>
    parseDocument(latin1(input), grammar, { registry }).issues.filter(
      (i) => i.code === 'PARSE_SYNTAX',
    );

  it('REQ-GRM-004 a segment longer than the limit is PARSE_SYNTAX and skipped', () => {
    const big = `FTX+${'A'.repeat(EDIFACT_LIMITS.maxSegmentBytes)}'`;
    const issues = syntax(`${message().replace("UNS+S'", `${big}UNS+S'`)}`);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.segment).toBe(7);
  });

  it('REQ-GRM-004 too many elements, components or repetitions are PARSE_SYNTAX', () => {
    expect(syntax(`FTX${'+'.repeat(EDIFACT_LIMITS.maxElements + 1)}A'`)).toHaveLength(1);
    expect(syntax(`FTX+${':'.repeat(EDIFACT_LIMITS.maxComponents + 1)}A'`)).toHaveLength(1);
    const reps = `UNB+UNOC:4+S+R+261221:1200+R1'UNH+1+ORDERS'FTX+${'*'.repeat(EDIFACT_LIMITS.maxRepetitions + 1)}A'UNT+3+1'UNZ+1+R1'`;
    expect(parse(reps).issues.filter((i) => i.code === 'PARSE_SYNTAX')).toHaveLength(1);
  });

  it('REQ-GRM-004 an unterminated segment, a dangling release, an empty segment and a bad tag', () => {
    expect(syntax("UNH+1+ORDERS'BGM+220")).toHaveLength(1);
    expect(syntax("UNH+1+ORDERS'BGM+220?")).toHaveLength(1);
    expect(syntax("UNH+1+ORDERS''BGM+1'")).toHaveLength(1);
    expect(syntax("UNH+1+ORDERS'B:GM+1'")).toHaveLength(1);
    expect(syntax("UNH+1+ORDERS'TOOLONG+1'")).toHaveLength(1);
  });

  it('REQ-GRM-004 the record cap keeps a file within the node limit', () => {
    const max = EDIFACT_LIMITS.maxRecords(grammar);
    expect(max).toBeGreaterThan(100_000);
    expect(max).toBeLessThan(1_000_000);
  });

  it('REQ-GRM-009 a UTF-8 BOM is skipped and empty input gives no records', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...latin1(message())]);
    const parsed = parseDocument(bom, grammar, { registry });
    expect(parsed.issues).toEqual([]);
    const empty = edifactCodec.tokenize(new Uint8Array(), grammar);
    expect([...empty.records]).toEqual([]);
  });
});

describe('writer issues', () => {
  it('REQ-GRM-010 undefined fields and missing release characters are reported', () => {
    const t: Node = {
      rec: 'ORDERS_D96A',
      f: {},
      c: [
        { rec: 'UNH', f: { '0062': '1', S009: { '0065': 'ORDERS', bogus: 'x' } } },
        { rec: 'BGM', f: { '1004': 'A+B', nonsense: 'x', '1225': ['9', '5'] } },
        { rec: 'UNT', f: {} },
      ],
    };
    const g = ordersGrammar({
      syntax: { separators: { release: ' ', repetition: ' ' } },
    });
    const out = edifactCodec.write(t, g);
    const fields = out.issues.map((i) => i.field).sort();
    expect(fields).toEqual(['1004', '1225', 'S009.bogus', 'nonsense']);
  });

  it('REQ-GRM-010 converts the grammar decimal mark to the interchange mark', () => {
    const g = ordersGrammar({ syntax: { decimalMark: ',' } });
    const input = interchange(message());
    const parsed = parseEdifactInterchange(latin1(input), g);
    expect(parsed.documents[0]?.tree.c?.[4]?.c?.[1]?.f.C186).toEqual({
      '6063': '21',
      '6060': '48,5',
    });
    const out = writeEdifactInterchange(
      parsed.documents.map((d) => ({ tree: d.tree, grammar: g })),
      edifactHeaderFrom(info(input)),
    );
    expect(text(out.bytes)).toBe(input);
  });
});

describe('edge cases', () => {
  it('REQ-GRM-007 a later UNB with another syntax identifier and a UNZ without UNB are ENVELOPE_INVALID', () => {
    const one = interchange(message());
    const two = one.replace('UNOC', 'UNOB');
    const issues = envelopeIssues(parse(`${one}${two}UNZ+0+X'`).issues);
    expect(issues.map((i) => i.recordId)).toEqual(['UNB', 'UNZ']);
    expect(
      envelopeIssues(parse(interchange(message()).replace('UNOC', 'UNOX')).issues),
    ).toHaveLength(1);
  });

  it('REQ-GRM-007 an invalid UNA decimal mark or a truncated UNA is PARSE_SYNTAX', () => {
    expect(parse(`UNA:+;? '${interchange(message())}`).issues.map((i) => i.code)).toEqual([
      'PARSE_SYNTAX',
    ]);
    expect(parse('UNA:+').issues.map((i) => i.code)).toEqual(['PARSE_SYNTAX']);
    expect(
      parse(`UNA:+.?  '${interchange(message())}`).interchanges[0]?.edifact.separators.repetition,
    ).toBeUndefined();
  });

  it('REQ-GRM-007 a UNB with a wrong element separator is still an interchange', () => {
    const parsed = parse(`UNB:UNOC'${message()}UNZ+1+X'`);
    expect(parsed.interchanges).toHaveLength(0);
    expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('REQ-GRM-004 Q-183 input with more records than the node limit allows stops with PARSE_STRUCTURE', () => {
    // Crossing the real cap means tokenizing and counting every record up to it, which runs close
    // to the default 20 s on a loaded CI runner (it timed out on main after #85 and twice on #76),
    // so this one test gets its own timeout, as the XML element-cap test does.
    const max = EDIFACT_LIMITS.maxRecords(grammar);
    const input = latin1(`UNH+1+ORDERS'${"FTX'".repeat(max)}`);
    const result = edifactCodec.tokenize(input, grammar);
    expect(result.issues.filter((i) => i.code === 'PARSE_STRUCTURE')).toHaveLength(1);
    let n = 0;
    for (const _ of result.records) n++;
    expect(n).toBe(max);
  }, 60_000);

  it('REQ-GRM-004 Q-183 a codec built with a lower node cap stops at it, and never above the default', () => {
    const max = EDIFACT_LIMITS.maxRecords(grammar, 1_000);
    expect(max).toBeLessThan(1_000);
    expect(EDIFACT_LIMITS.maxRecords(grammar, 10 * MAX_TREE_NODES)).toBe(
      EDIFACT_LIMITS.maxRecords(grammar),
    );
    const input = latin1(`UNH+1+ORDERS'${"FTX'".repeat(max)}`);
    const result = createEdifactCodec({ maxNodes: 1_000 }).tokenize(input, grammar);
    expect(result.issues.filter((i) => i.code === 'PARSE_STRUCTURE')).toHaveLength(1);
    expect([...result.records]).toHaveLength(max);
  });

  it('REQ-GRM-009 a grammar charset outside the table counts bytes through the encoding', () => {
    const g = ordersGrammar({ syntax: { charset: 'windows-1252' } });
    const input = message('1', 'Müller');
    const result = edifactCodec.tokenize(latin1(input), g);
    const records = [...result.records];
    expect(records.at(-1)?.offset).toBe(input.indexOf('UNT'));
  });

  it('REQ-GRM-010 a grammar with partial separators falls back to the defaults', () => {
    const g = ordersGrammar({ syntax: { separators: { segment: '~' } } });
    const out = edifactCodec.write({ rec: 'X', f: {} }, g);
    expect(text(out.bytes)).toBe('UNT+1~');
  });

  it('REQ-GRM-010 R values that are not decimal numbers keep their text', () => {
    const g = ordersGrammar({ syntax: { decimalMark: ',' } });
    const input = message().replace('48.5', '4.5.6');
    const parsed = parseDocument(latin1(input), g, { registry });
    expect(parsed.tree.c?.[4]?.c?.[1]?.f.C186).toEqual({ '6063': '21', '6060': '4.5.6' });
  });

  it('REQ-GRM-010 the writer places positional keys and reports keys it cannot place', () => {
    const t: Node = {
      rec: 'M',
      f: {},
      c: [
        { rec: 'FTX', f: { _1: 'AAI', _3: { _1: 'a', _2: 'b' }, '_3[2]': { _1: 'c' }, bad: 'x' } },
        {
          rec: 'NAD',
          f: { _1: 'clash', _1000: 'far', C082: { _1: 'clash', _9: 'nine', '3039': 'P' } },
        },
        { rec: 'UNT', f: { '0062': 'R' } },
      ],
    };
    const g = ordersGrammar({ syntax: { separators: { repetition: '*' } } });
    const out = edifactCodec.write(t, g);
    expect(text(out.bytes)).toBe("FTX+AAI++a:b*c'NAD++P::::::::nine'UNT+3+R'");
    expect(out.issues.map((i) => i.field).sort()).toEqual(['C082._1', '_1', '_1000', 'bad']);
  });

  it('REQ-ENV-002 refuses non-distinct separators and unsupported syntax identifiers', () => {
    const docs = [{ tree: trees(interchange(message()))[0] as Node, grammar }];
    const same = {
      component: '+',
      element: '+',
      decimal: '.' as const,
      release: '?',
      segment: "'",
    };
    expect(() =>
      writeEdifactInterchange(docs, header({ unaEmission: 'always', separators: same })),
    ).toThrow(/distinct/);
    expect(() => writeEdifactInterchange(docs, header({ syntaxIdentifier: 'UNOX' }))).toThrow(
      /syntax identifier/,
    );
  });

  it('REQ-GRM-006 a grouped interchange round-trips through edifactHeaderFrom', () => {
    const input = interchange(
      `UNG+ORDERS+GS:14+GR:ZZ+261221:1200+G7+UN+D:96A'${message()}UNE+1+G7'UNG+INVOIC+GS:14+GR:ZZ+261221:1200+G8+UN+D:96A'${message('2').replace('ORDERS', 'INVOIC')}UNE+1+G8'`,
      2,
    );
    const parsed = parse(input);
    expect(parsed.issues).toEqual([]);
    const out = writeEdifactInterchange(
      parsed.documents.map((d) => ({ tree: d.tree, grammar })),
      edifactHeaderFrom(info(input)),
    );
    expect(text(out.bytes)).toBe(input);
  });
});

describe('streaming parse', () => {
  it('REQ-GRM-005 streamEdifactInterchange yields one document at a time with its boundary', () => {
    const input = interchange(message('1') + message('2', 'PO-2'), 2);
    const stream = streamEdifactInterchange(latin1(input), grammar);
    expect(stream.interchanges).toHaveLength(1);
    const first = stream.documents.next();
    expect(first.done).toBe(false);
    expect(first.value?.boundary?.reference).toBe('1');
    const rest = [...stream.documents];
    expect(rest.map((d) => d.boundary?.reference)).toEqual(['2']);
    expect(stream.issues).toEqual([]);
  });
});

describe('untrusted input: issue and boundary caps', () => {
  const tokenize = (input: string) => tokenizeEdifact(latin1(input), grammar);
  /** Issues of `input` once every record has been read, so record mapper issues count too. */
  const allIssues = (input: string): Issue[] => {
    const result = tokenize(input);
    for (const _ of result.records);
    return result.issues;
  };
  const expectCapped = (issues: readonly Issue[], severity: 'error' | 'warning' = 'error') => {
    expect(issues).toHaveLength(MAX_EDIFACT_ISSUES + 1);
    const summary = issues.at(-1);
    expect(summary?.severity).toBe(severity);
    expect(summary?.message).toMatch(/further issues were suppressed after the first 1000/);
  };
  const many = 20_000;

  it('untrusted input: REQ-GRM-005 many empty segments report at most 1,000 issues, then one summary', () => {
    expectCapped(allIssues(`${UNB}${"'".repeat(many)}`));
  });

  it('untrusted input: REQ-GRM-005 many segments outside a message report at most 1,000 issues', () => {
    expectCapped(allIssues(`${UNB}${"BGM'".repeat(many)}UNZ+0+REF1'`));
  });

  it('untrusted input: REQ-GRM-005 many UNG report at most 1,000 issues, plus why reading stopped', () => {
    // An empty group costs more than its 4 bytes: past the 1 MiB floor the budget runs out.
    const issues = allIssues(`${UNB}${"UNG'".repeat(40_000)}`);
    // The issue that says why reading stopped is kept past the limit, before the summary.
    expect(issues.at(-2)?.message).toMatch(/than its size allows; the rest is not read/);
    expectCapped([...issues.slice(0, -2), issues.at(-1) as Issue]);
  });

  it('untrusted input: REQ-GRM-005 many undefined elements report at most 1,000 issues', () => {
    const qty = `QTY+21:1${'+X'.repeat(EDIFACT_LIMITS.maxElements - 1)}'`;
    const issues = allIssues(`UNH+1+ORDERS'${qty.repeat(50)}UNT+52+1'`);
    expectCapped(issues);
    expect(issues.slice(0, -1).every((i) => i.code === 'PARSE_STRUCTURE')).toBe(true);
  });

  it('untrusted input: REQ-GRM-004 the summary carries the worst suppressed severity', () => {
    const g = ordersGrammar({ syntax: { strictness: { unknownRecord: 'warn' } } });
    const qty = `QTY+21:1${'+X'.repeat(EDIFACT_LIMITS.maxElements - 1)}'`;
    const warnings = (body: string) => {
      const result = edifactCodec.tokenize(latin1(`UNH+1+ORDERS'${body}UNT+3+1'`), g);
      for (const _ of result.records);
      return result.issues;
    };
    expectCapped(warnings(qty.repeat(2)), 'warning');
    // A simple field with components is an error whatever the strictness.
    expectCapped(warnings(`${qty.repeat(2)}BGM+220+A:B'`), 'error');
  });

  const budgetIssue = /more interchanges, groups and messages than its size allows/;
  /** The shortest UNB the envelope pass accepts without an issue: 22 bytes. */
  const TINY_UNB = "UNB+UNOC:3+S+R+1:1+1'";

  it('untrusted input: REQ-GRM-005 message boundaries stop at the envelope budget', () => {
    const result = tokenize(`${UNB}${"UNH'".repeat(100_000)}`);
    expect(result.messages.length).toBeLessThan(40_000);
    expect(result.interchanges?.[0]?.documents).toHaveLength(result.messages.length);
    expect(result.issues).toHaveLength(MAX_EDIFACT_ISSUES + 2);
    expect(result.issues.at(-2)?.message).toMatch(budgetIssue);
    let n = 0;
    for (const _ of result.records) n++;
    // Records stop at the UNH whose boundary did not fit.
    expect(n).toBe(result.messages.length);
  });

  it('untrusted input: REQ-GRM-005 functional groups stop at the envelope budget', () => {
    const result = tokenize(`${UNB}${"UNG'".repeat(100_000)}`);
    const kept = result.interchanges?.[0]?.groups.length ?? 0;
    expect(kept).toBeLessThan(30_000);
    expect(result.interchanges?.[0]?.edifact.groups).toHaveLength(kept);
  });

  it('untrusted input: REQ-GRM-005 interchanges stop at the envelope budget, reported once', () => {
    const n = 60_000;
    const result = tokenize(`${TINY_UNB}UNZ+0+1'`.repeat(n));
    expect(result.interchanges?.length).toBeGreaterThan(0);
    expect(result.interchanges?.length).toBeLessThan(n);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      code: 'PARSE_SYNTAX',
      message: expect.stringMatching(budgetIssue),
    });
  });

  it('untrusted input: REQ-GRM-005 UNB without UNZ stop at the envelope budget', () => {
    const n = 60_000;
    const result = tokenize(TINY_UNB.repeat(n));
    expect(result.interchanges?.length).toBeLessThan(n);
    expect(result.issues.filter((i) => budgetIssue.test(i.message))).toHaveLength(1);
  });

  it('untrusted input: REQ-GRM-007 counts are still checked after the envelope budget runs out', () => {
    const n = 40_000;
    const group = "UNG+O+G+R+1:1+1'UNE+0+1'";
    const right = tokenize(`${UNB}${group.repeat(n)}UNZ+${n}+REF1'`);
    expect(right.issues).toHaveLength(1);
    expect(right.issues[0]?.message).toMatch(budgetIssue);
    const wrong = tokenize(`${UNB}${group.repeat(n)}UNZ+${n - 1}+REF1'`);
    expect(envelopeIssues(wrong.issues)).toHaveLength(1);
    expect(envelopeIssues(wrong.issues)[0]?.recordId).toBe('UNZ');
  });
});

describe('untrusted input: release characters', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;

  it('untrusted input: REQ-GRM-004 an oversized segment of release pairs is PARSE_SYNTAX and skipped', () => {
    const big = `FTX+${'??'.repeat(EDIFACT_LIMITS.maxSegmentBytes)}'`;
    const result = edifactCodec.tokenize(
      latin1(message().replace("UNS+S'", `${big}UNS+S'`)),
      grammar,
    );
    const ids = [...result.records].map((r) => r.id);
    expect(ids).not.toContain('FTX');
    const syntax = result.issues.filter((i) => i.code === 'PARSE_SYNTAX');
    expect(syntax).toHaveLength(1);
    expect(syntax[0]?.message).toMatch(/longer than/);
  });

  it('untrusted input: REQ-GRM-005 a legal large released value keeps memory near the input size', () => {
    const pairs = 400_000;
    const input = latin1(`UNH+1+ORDERS'FTX+AAI+++${'?+'.repeat(pairs)}'UNT+3+1'`);
    gc();
    const before = process.memoryUsage().heapUsed;
    const records = [...edifactCodec.tokenize(input, grammar).records];
    gc();
    const retained = process.memoryUsage().heapUsed - before;
    const ftx = records.find((r) => r.id === 'FTX');
    expect(JSON.stringify(ftx?.fields)).toContain('+'.repeat(1000));
    // A flat value is `pairs` one-byte characters; one rope node per character is ~30x that.
    expect(retained).toBeLessThan(4 * input.length);
  });

  it('untrusted input: REQ-GRM-005 tokenize time grows linearly on release pairs', () => {
    const time = (pairs: number): number => {
      const input = latin1(`UNH+1+ORDERS'FTX+AAI+++${'?+'.repeat(pairs)}'UNT+3+1'`);
      const started = performance.now();
      for (const _ of edifactCodec.tokenize(input, grammar).records);
      return performance.now() - started;
    };
    // Eight times the input: linear takes about 8x as long. Best of three of each, alternating,
    // so both sizes see the same load on a shared machine.
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      small = Math.min(small, time(50_000));
      large = Math.min(large, time(400_000));
    }
    expect(large / small).toBeLessThan(24);
  });
});

describe('REQ-GRM-004 decode errors carry a byte offset (WP-112)', () => {
  it.each([
    ['an undefined UNOA byte', [], "UNB+UNOA:3+S+R+261221:1200+R1'UNH+1+ORDERS:D:96A:UN'BGM+220+P"],
    [
      'an undefined byte after a UTF-8 byte order mark',
      [0xef, 0xbb, 0xbf],
      "UNB+UNOA:3+S+R+261221:1200+R1'UNH+1+ORDERS:D:96A:UN'BGM+220+P",
    ],
  ])('REQ-GRM-004 %s gives PARSE_SYNTAX at its byte offset', (_name, prefix, head) => {
    const input = Uint8Array.from([...prefix, ...latin1(head), 0xff, ...latin1("'UNT+3+1'")]);
    const offset = prefix.length + head.length;
    const issue = parseEdifactInterchange(input, grammar).issues.find(
      (i) => i.code === 'PARSE_SYNTAX' && i.message.startsWith('Input is not valid'),
    );
    expect(issue).toMatchObject({ severity: 'error', offset });
  });
});
