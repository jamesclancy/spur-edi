import type { GrammarDocument } from '@spur/grammar';
import * as fc from 'fast-check';
import iconv from 'iconv-lite';
import { describe, expect, it, vi } from 'vitest';
import { fixedLayout, type Slot } from '../src/codecs/fixed/layout.ts';
import { readLines } from '../src/codecs/fixed/lines.ts';
import { fillValue, stripValue } from '../src/codecs/fixed/pad.ts';
import { headOf, tokenizeFixed } from '../src/codecs/fixed/reader.ts';
import {
  CodecRegistry,
  createCodecRegistry,
  createFixedCodec,
  FIXED_LINE_FIELD,
  fixedCodec,
  MAX_CODEC_ISSUES,
  type Node,
  parseDocument,
  resolveCharset,
  serializeDocument,
  treeEquals,
} from '../src/index.ts';
import { buildTree } from '../src/structure/tree-builder.ts';
import { MAX_TREE_NODES } from '../src/tree/schema.ts';
import { fixedDoc, fixedGrammar } from './fixed-grammar.ts';

const registry = new CodecRegistry().register(fixedCodec);
const latin1 = (text: string): Uint8Array => Uint8Array.from(iconv.encode(text, 'latin1'));
const fromLatin1 = (bytes: Uint8Array): string => iconv.decode(Buffer.from(bytes), 'latin1');

/** An HDR line of the ACME sample: 92 characters. */
const hdr = (order = 'PO-1', date = '20261221', street = '1 Main Street', city = 'Springfield') =>
  `HDR${order.padEnd(10)}${date}${street.padEnd(35)}${city.padEnd(35)} `;
/** A LIN line of the ACME sample: 30 characters. */
const lin = (n: number, item: string, qty: string) =>
  `LIN${String(n).padStart(6, '0')}${item.padEnd(12)}${qty.padStart(9, '0')}`;

const ORDER = `${hdr()}\n${lin(1, 'WIDGET-9', '4')}\n${lin(2, 'GADGET-3', '12')}\n`;

const ORDER_TREE: Node = {
  rec: 'acme_order_v1',
  f: {},
  c: [
    {
      rec: 'HDR',
      f: {
        recordType: 'HDR',
        orderNumber: 'PO-1',
        orderDate: '20261221',
        shipTo: { street: '1 Main Street', city: 'Springfield' },
      },
    },
    {
      rec: 'LINES',
      f: {},
      c: [
        { rec: 'LIN', f: { recordType: 'LIN', lineNumber: '1', item: 'WIDGET-9', quantity: '4' } },
      ],
    },
    {
      rec: 'LINES',
      f: {},
      c: [
        { rec: 'LIN', f: { recordType: 'LIN', lineNumber: '2', item: 'GADGET-3', quantity: '12' } },
      ],
    },
  ],
};

function parse(input: string | Uint8Array, grammar = fixedGrammar(), reg = registry) {
  return parseDocument(typeof input === 'string' ? latin1(input) : input, grammar, {
    registry: reg,
  });
}

function write(tree: Node, grammar = fixedGrammar(), reg = registry) {
  return serializeDocument(tree, grammar, { registry: reg });
}

const withLength = (level: 'error' | 'warn') =>
  fixedGrammar((doc) => ({
    ...doc,
    syntax: { ...doc.syntax, strictness: { ...doc.syntax?.strictness, length: level } },
  }));

const withCharset = (charset: string) =>
  fixedGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset } }));

describe('fixed-width codec (WP-105)', () => {
  it('REQ-GRM-014 is registered in createCodecRegistry for editype fixed', () => {
    expect(createCodecRegistry().get('fixed')).toBe(fixedCodec);
  });

  it('AC1 REQ-GRM-004 maps records by the id in columns 1 to 3 into records and groups', () => {
    const parsed = parse(ORDER);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('AC1 REQ-GRM-004 an unmatched record id is PARSE_STRUCTURE with line number and byte offset', () => {
    const input = `${hdr()}\nXYZsomething\n${lin(1, 'WIDGET-9', '4')}\n`;
    const parsed = parse(input);
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        recordId: 'XYZ',
        nodePath: 'XYZ[1]',
        segment: 2,
        offset: 93,
      }),
    ]);
    // The line is kept whole, so the round trip loses nothing.
    expect(parsed.tree.c?.[1]).toEqual({ rec: 'XYZ', f: { [FIXED_LINE_FIELD]: 'XYZsomething' } });
    expect(fromLatin1(write(parsed.tree).bytes)).toBe(input);
  });

  it('AC1 REQ-GRM-004 an unmatched record id follows strictness.unknownRecord warn', () => {
    const grammar = fixedGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, strictness: { unknownRecord: 'warn' } },
    }));
    const parsed = parse(`${hdr()}\n${lin(1, 'A', '1')}\nZZZ\n`, grammar);
    expect(parsed.issues.map((i) => [i.code, i.severity, i.segment, i.offset])).toEqual([
      ['PARSE_STRUCTURE', 'warning', 3, 124],
    ]);
  });

  it('AC2 section-9 strips left-aligned space padding and right-aligned zero padding on read', () => {
    const lines = parse(ORDER).tree.c?.[1]?.c?.[0];
    expect(lines?.f).toEqual({
      recordType: 'LIN',
      lineNumber: '1',
      item: 'WIDGET-9',
      quantity: '4',
    });
  });

  it('AC2 section-9 pads and aligns values on write', () => {
    const written = write(ORDER_TREE);
    expect(written.issues).toEqual([]);
    expect(fromLatin1(written.bytes)).toBe(ORDER);
    const line = fromLatin1(written.bytes).split('\n')[1] ?? '';
    expect(line.slice(3, 9)).toBe('000001');
    expect(line.slice(9, 21)).toBe('WIDGET-9    ');
    expect(line.slice(21)).toBe('000000004');
  });

  it('AC2 section-9 writes the record id when the tree leaves the id field out, and blanks missing fields', () => {
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        { rec: 'HDR', f: { orderNumber: 'PO-9', shipTo: { city: 'Rome' } } },
        { rec: 'LINES', f: {}, c: [{ rec: 'LIN', f: { item: 'X' } }] },
      ],
    };
    const text = fromLatin1(write(tree).bytes);
    expect(text).toBe(`${hdr('PO-9', '        ', '', 'Rome')}\nLIN      X                    \n`);
  });

  it('AC3 REQ-GRM-004 a short line under strictness.length error is an error with line and offset', () => {
    const input = `${hdr()}\n${lin(1, 'WIDGET-9', '4').slice(0, 25)}\n`;
    const parsed = parse(input, withLength('error'));
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_SYNTAX',
        severity: 'error',
        recordId: 'LIN',
        segment: 2,
        offset: 93,
      }),
    ]);
    // The columns that are there still read.
    expect(parsed.tree.c?.[1]?.c?.[0]?.f).toEqual({
      recordType: 'LIN',
      lineNumber: '1',
      item: 'WIDGET-9',
      quantity: '0',
    });
  });

  it('AC3 REQ-GRM-004 a short line under strictness.length warn is a warning with line and offset', () => {
    const input = `${hdr()}\n${lin(1, 'WIDGET-9', '4').slice(0, 12)}\n`;
    const parsed = parse(input, withLength('warn'));
    expect(parsed.issues.map((i) => [i.code, i.severity, i.segment, i.offset])).toEqual([
      ['PARSE_SYNTAX', 'warning', 2, 93],
    ]);
    expect(parsed.tree.c?.[1]?.c?.[0]?.f).toEqual({
      recordType: 'LIN',
      lineNumber: '1',
      item: 'WID',
    });
  });

  it('AC3 REQ-GRM-004 a long line is reported under strictness.length too', () => {
    const parsed = parse(`${hdr()}\n${lin(1, 'A', '1')}XX\n`);
    expect(parsed.issues.map((i) => [i.code, i.severity, i.segment])).toEqual([
      ['PARSE_SYNTAX', 'error', 2],
    ]);
    expect(parsed.issues[0]?.message).toContain('longer');
  });

  it('REQ-GRM-005 a line far longer than its layout is reported without splitting the whole line', () => {
    const extra = 2_000_000;
    const input = `${hdr()}${'A'.repeat(extra)}\n${lin(1, 'WIDGET-9', '4')}\n`;
    const from = vi.spyOn(Array, 'from');
    try {
      const parsed = parse(input);
      // Only as many characters as the widest record layout are ever split out of a line.
      const widest = Math.max(
        ...from.mock.calls.map(([arg]) => (typeof arg === 'string' ? arg.length : 0)),
        0,
      );
      expect(widest).toBeLessThanOrEqual(92);
      expect(parsed.issues.map((i) => [i.code, i.severity, i.segment, i.offset])).toEqual([
        ['PARSE_SYNTAX', 'error', 1, 0],
      ]);
      expect(parsed.issues[0]?.message).toContain(`has ${92 + extra} characters, longer`);
      expect(parsed.tree.c?.[0]?.f).toMatchObject({
        orderNumber: 'PO-1',
        shipTo: { city: 'Springfield' },
      });
    } finally {
      from.mockRestore();
    }
  });

  it('REQ-GRM-005 headOf splits only the first code points and counts the rest', () => {
    const text = `a\u{1F600}b${'c'.repeat(1_000_000)}`;
    const head = headOf(text, 3);
    expect(head.chars).toEqual(['a', '\u{1F600}', 'b']);
    expect(head.length).toBe(1_000_003);
    // A lone surrogate counts as one code point, as Array.from counts it.
    expect(headOf('\uD800x\uDC00', 5)).toEqual({ chars: ['\uD800', 'x', '\uDC00'], length: 3 });
  });

  it('REQ-CON-003 SPEC-Q-122 input whose tree would pass the node cap stops with line and offset', () => {
    const grammar = fixedGrammar();
    const lines = [hdr(), ...Array.from({ length: 10 }, (_, i) => lin(i + 1, 'X', '1'))];
    const input = latin1(`${lines.join('\n')}\n`);
    // Root, HDR, then two nodes (LINES group and LIN) per line: a cap of 9 takes three lines.
    const tokens = tokenizeFixed(input, fixedLayout(grammar.grammar), { maxNodes: 9 });
    const built = buildTree(grammar, tokens.records);
    expect(built.tree.c).toHaveLength(4);
    expect(tokens.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        segment: 5,
        offset: 92 + 1 + 3 * 31,
      }),
    ]);
    expect(tokens.issues[0]?.message).toContain('more than 9 nodes');
  });

  it('AC3 REQ-GRM-004 REQ-CON-003 Q-183 issues past the cap no longer stop tokenizing', () => {
    const grammar = withLength('warn');
    const count = MAX_CODEC_ISSUES + 5;
    const lines = [hdr(), ...Array.from({ length: count }, (_, i) => `${lin(i + 1, 'X', '1')}XX`)];
    const tokens = tokenizeFixed(latin1(`${lines.join('\n')}\n`), fixedLayout(grammar.grammar));
    const built = buildTree(grammar, tokens.records);
    // Every line is read: HDR plus one LINES group per LIN line.
    expect(built.tree.c).toHaveLength(1 + count);
    expect(tokens.issues).toHaveLength(MAX_CODEC_ISSUES + 1);
    expect(tokens.issues.some((i) => i.code === 'PARSE_STRUCTURE')).toBe(false);
    expect(tokens.issues.at(-1)?.message).toBe(
      `5 further issues were suppressed after the first ${MAX_CODEC_ISSUES}`,
    );
  });

  it('REQ-CON-003 SPEC-Q-122 the default node cap is the tree contract cap', () => {
    const grammar = fixedGrammar();
    const tokens = tokenizeFixed(latin1(ORDER), fixedLayout(grammar.grammar));
    expect([...tokens.records]).toHaveLength(3);
    expect(tokens.issues).toEqual([]);
    expect(MAX_TREE_NODES).toBe(1_000_000);
  });

  it('AC4 REQ-GRM-010 a value longer than its field is SERIALIZE_INVALID naming the record and field', () => {
    const tree = structuredClone(ORDER_TREE);
    const line = tree.c?.[2]?.c?.[0] as Node;
    line.f.item = 'MUCH-TOO-LONG-ITEM';
    const written = write(tree);
    expect(written.issues).toEqual([
      expect.objectContaining({
        code: 'SERIALIZE_INVALID',
        severity: 'error',
        recordId: 'LIN',
        nodePath: 'LINES[2]/LIN[1]',
        field: 'item',
      }),
    ]);
    // Never truncated: the columns stay blank.
    expect(fromLatin1(written.bytes).split('\n')[2]).toBe(lin(2, '', '12'));
  });

  it('AC4 REQ-GRM-010 an overlong composite sub-field and an overlong number are reported by address', () => {
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        { rec: 'HDR', f: { shipTo: { street: 'x'.repeat(36) } } },
        { rec: 'LINES', f: {}, c: [{ rec: 'LIN', f: { quantity: '1234567890' } }] },
      ],
    };
    expect(write(tree).issues.map((i) => [i.code, i.nodePath, i.field])).toEqual([
      ['SERIALIZE_INVALID', 'HDR[1]', 'shipTo.street'],
      ['SERIALIZE_INVALID', 'LINES[1]/LIN[1]', 'quantity'],
    ]);
  });

  it('AC5 REQ-GRM-006 canonical input is byte-equal after parse and serialize', () => {
    const input = latin1(ORDER);
    expect(Buffer.from(write(parse(input).tree).bytes).equals(Buffer.from(input))).toBe(true);
  });

  it('AC5 REQ-GRM-006 CRLF input is semantically equal, and byte-equal with a CRLF codec', () => {
    const crlf = ORDER.replaceAll('\n', '\r\n');
    const parsed = parse(crlf);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
    expect(fromLatin1(write(parsed.tree).bytes)).toBe(ORDER);
    const crlfRegistry = new CodecRegistry().register(createFixedCodec({ lineEnding: '\r\n' }));
    expect(fromLatin1(write(parsed.tree, fixedGrammar(), crlfRegistry).bytes)).toBe(crlf);
  });

  it('AC5 REQ-GRM-006 input without a final line ending is semantically equal', () => {
    const parsed = parse(ORDER.slice(0, -1));
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('AC5 REQ-GRM-006 property: generated values within each field length round-trip', () => {
    const text = (max: number) =>
      fc
        .string({ unit: fc.constantFrom(...'ABCXYZ019-/. äé'), minLength: 1, maxLength: max })
        .filter((s) => s.trim() === s);
    fc.assert(
      fc.property(
        text(10),
        fc.array(fc.record({ item: text(12), quantity: fc.bigInt(0n, 999_999_999n) }), {
          minLength: 1,
          maxLength: 5,
        }),
        (order, lines) => {
          const tree: Node = {
            rec: 'acme_order_v1',
            f: {},
            c: [
              { rec: 'HDR', f: { recordType: 'HDR', orderNumber: order, orderDate: '20261221' } },
              ...lines.map((l, i) => ({
                rec: 'LINES',
                f: {},
                c: [
                  {
                    rec: 'LIN',
                    f: {
                      recordType: 'LIN',
                      lineNumber: String(i + 1),
                      item: l.item,
                      quantity: l.quantity.toString(),
                    },
                  },
                ],
              })),
            ],
          };
          const written = write(tree);
          expect(written.issues).toEqual([]);
          const parsed = parse(written.bytes);
          expect(parsed.issues).toEqual([]);
          expect(treeEquals(parsed.tree, tree)).toBe(true);
          expect(Buffer.from(write(parsed.tree).bytes).equals(Buffer.from(written.bytes))).toBe(
            true,
          );
        },
      ),
    );
  });

  it('REQ-GRM-009 ISO-8859-1 input: columns count characters, offsets count bytes', () => {
    const grammar = withCharset('UTF-8');
    const input = `${hdr('MÜLLER-1')}\n${lin(1, 'ÄÖÜ', '1')}\nQQQ\n`;
    const utf8 = new TextEncoder().encode(input);
    const parsed = parse(utf8, grammar);
    expect(parsed.tree.c?.[0]?.f.orderNumber).toBe('MÜLLER-1');
    expect(parsed.tree.c?.[1]?.c?.[0]?.f.item).toBe('ÄÖÜ');
    // 92 characters + LF, one of them two bytes; 30 characters + LF, three of them two bytes.
    expect(parsed.issues[0]?.offset).toBe(94 + 34);
    expect(new TextDecoder().decode(write(parsed.tree, grammar).bytes)).toBe(input);
    const latin = parse(latin1(input));
    expect(latin.tree.c?.[0]?.f.orderNumber).toBe('MÜLLER-1');
    expect(latin.issues[0]?.offset).toBe(93 + 31);
  });

  it('REQ-GRM-009 a byte order mark is skipped and decides the encoding', () => {
    const utf8 = new TextEncoder().encode(`\uFEFF${ORDER}`);
    const parsed = parse(utf8);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
    const utf16 = (text: string) => Uint8Array.from(iconv.encode(`\uFEFF${text}`, 'utf-16le'));
    expect(parse(utf16(ORDER)).tree).toEqual(ORDER_TREE);
    const wide = parse(utf16(`${ORDER}ZZZ\n`));
    expect(wide.issues.map((i) => [i.segment, i.offset])).toEqual([[4, 2 + 2 * ORDER.length]]);
  });

  it('REQ-GRM-009 a later line starting with BOM-like bytes is not read as a BOM', () => {
    const input = `${hdr()}\nÿþZ\n`;
    const parsed = parse(input);
    expect(parsed.tree.c?.[1]).toEqual({ rec: 'ÿþZ', f: { [FIXED_LINE_FIELD]: 'ÿþZ' } });
  });

  it('REQ-GRM-009 bytes invalid in the charset are PARSE_SYNTAX for that line', () => {
    const bytes = new Uint8Array([
      ...new TextEncoder().encode(`${hdr()}\n`),
      0xff,
      0xfe,
      0x41,
      0x0a,
    ]);
    const parsed = parse(bytes, withCharset('UTF-8'));
    expect(parsed.issues.map((i) => [i.code, i.severity, i.segment, i.offset])).toEqual([
      ['PARSE_SYNTAX', 'error', 2, 93],
      expect.arrayContaining(['PARSE_STRUCTURE']),
    ]);
  });

  it('REQ-GRM-009 a value outside the charset is FIELD_INVALID on write', () => {
    const tree = structuredClone(ORDER_TREE);
    const header = tree.c?.[0] as Node;
    header.f.orderNumber = 'PO-€';
    const written = write(tree);
    expect(written.issues.map((i) => [i.code, i.field])).toEqual([
      ['FIELD_INVALID', 'orderNumber'],
    ]);
    expect(fromLatin1(written.bytes).split('\n')[0]).toBe(hdr(''));
  });

  describe('REQ-GRM-009 plain UTF-16 input without a byte order mark is big-endian (SPEC-Q-210)', () => {
    const TEXT = '一一\nAB\n';
    const utf16 = resolveCharset('UTF-16');
    const texts = (bytes: Uint8Array) => [...readLines(bytes, utf16)].map((line) => line.text);
    const be = (text: string) => Uint8Array.from(iconv.encode(text, 'utf-16be'));
    const le = (text: string) => Uint8Array.from(iconv.encode(text, 'utf-16le'));

    it('REQ-GRM-009 BOM-less big-endian input splits and decodes every line in that order', () => {
      // Regression: lines were split as LE while each line's byte order was guessed, so U+4E00
      // (low byte 00) came back as "NN", and BE input was read as one line.
      expect(texts(be(TEXT))).toEqual(['一一', 'AB']);
      const parsed = parse(be(ORDER), withCharset('UTF-16'));
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(ORDER_TREE);
    });

    it('REQ-GRM-009 BOM-less little-endian input is read as big-endian and reported, never guessed', () => {
      expect(texts(le(TEXT))).toEqual([iconv.decode(Buffer.from(le(TEXT)), 'utf-16be')]);
      const parsed = parse(le(ORDER), withCharset('UTF-16'));
      expect(parsed.issues.length).toBeGreaterThan(0);
      expect(parsed.issues.every((i) => i.severity === 'error')).toBe(true);
    });

    it('REQ-GRM-009 a byte order mark in either order still decides the encoding', () => {
      expect(texts(be(`\uFEFF${TEXT}`))).toEqual(['一一', 'AB']);
      expect(texts(le(`\uFEFF${TEXT}`))).toEqual(['一一', 'AB']);
      expect([...readLines(le(TEXT), resolveCharset('UTF-16LE'))].map((l) => l.text)).toEqual([
        '一一',
        'AB',
      ]);
    });
  });

  describe('REQ-GRM-009 a U+FEFF that would start the document (SPEC-Q-209)', () => {
    // Record id after the data, so the first field of the first line starts the document.
    const idLast = (charset: string) =>
      fixedGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, charset, recordId: { start: 93, length: 3 } },
      }));
    const tree = (recordType: string): Node => {
      const changed = structuredClone(ORDER_TREE);
      const header = changed.c?.[0] as Node;
      header.f.recordType = recordType;
      return changed;
    };

    it.each(['UTF-8', 'UTF-16LE', 'UTF-16BE', 'UTF-16'])(
      'REQ-GRM-009 is FIELD_INVALID on write in %s and its columns stay blank, never lost silently',
      (charset) => {
        const grammar = idLast(charset);
        const written = write(tree('\uFEFFHD'), grammar);
        expect(written.issues.map((i) => [i.code, i.recordId, i.field])).toEqual([
          ['FIELD_INVALID', 'HDR', 'recordType'],
        ]);
        const back = parse(written.bytes, grammar);
        expect(back.tree.c?.[0]?.f.recordType).toBeUndefined();
        expect(back.tree.c?.[0]?.f.orderNumber).toBe('PO-1');
      },
    );

    it('REQ-GRM-009 a U+FEFF later in the document round trips', () => {
      const grammar = idLast('UTF-8');
      const changed = tree('HDR');
      const header = changed.c?.[0] as Node;
      header.f.orderNumber = '\uFEFFPO-1';
      const lin = changed.c?.[1]?.c?.[0] as Node;
      lin.f.recordType = '\uFEFFLI';
      const written = write(changed, grammar);
      expect(written.issues).toEqual([]);
      const back = parse(written.bytes, grammar);
      expect(back.issues).toEqual([]);
      expect(back.tree).toEqual(changed);
    });

    it('REQ-GRM-009 an unknown first record starting with U+FEFF is FIELD_INVALID on write', () => {
      const grammar = withCharset('UTF-8');
      const changed = structuredClone(ORDER_TREE);
      changed.c?.unshift({ rec: 'ZZZ', f: { [FIXED_LINE_FIELD]: '\uFEFFZZZ' } });
      const written = write(changed, grammar);
      expect(written.issues.map((i) => [i.code, i.recordId, i.field])).toEqual([
        ['FIELD_INVALID', 'ZZZ', FIXED_LINE_FIELD],
      ]);
      expect(new TextDecoder().decode(written.bytes).startsWith('HDR')).toBe(true);
    });
  });

  it('REQ-GRM-004 an empty line is reported under strictness.unknownRecord and skipped', () => {
    const parsed = parse(`${hdr()}\n\n${lin(1, 'A', '1')}\n`);
    expect(parsed.issues.map((i) => [i.code, i.severity, i.segment, i.offset])).toEqual([
      ['PARSE_STRUCTURE', 'error', 2, 93],
    ]);
  });

  it('REQ-GRM-010 writer reports tree shapes a fixed-width line cannot hold', () => {
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        {
          rec: 'HDR',
          f: {
            orderNumber: ['A', 'B'],
            orderDate: { a: '1' },
            shipTo: 'flat',
            extra: 'x',
          },
        },
        {
          rec: 'HDR',
          f: { shipTo: { street: 'a\nb', zip: '1' }, orderNumber: 'ok\r' },
        },
        { rec: 'LINES', f: {}, c: [{ rec: 'LIN', f: { quantity: 'abc' } }] },
        { rec: 'ZZZ', f: {} },
        { rec: 'ZZZ', f: { [FIXED_LINE_FIELD]: 'Z\nZ' } },
        { rec: 'ZZZ', f: { [FIXED_LINE_FIELD]: 'Z€' } },
        { rec: 'ZZZ', f: { [FIXED_LINE_FIELD]: 'ZZZ kept' } },
      ],
    };
    const written = write(tree);
    expect(written.issues.map((i) => [i.code, i.nodePath, i.field ?? null])).toEqual([
      ['SERIALIZE_INVALID', 'HDR[1]', 'orderNumber'],
      ['SERIALIZE_INVALID', 'HDR[1]', 'orderDate'],
      ['SERIALIZE_INVALID', 'HDR[1]', 'shipTo'],
      ['SERIALIZE_INVALID', 'HDR[1]', 'extra'],
      ['SERIALIZE_INVALID', 'HDR[2]', 'shipTo.street'],
      ['SERIALIZE_INVALID', 'HDR[2]', 'shipTo.zip'],
      ['SERIALIZE_INVALID', 'HDR[2]', 'orderNumber'],
      ['FIELD_INVALID', 'LINES[1]/LIN[1]', 'quantity'],
      ['SERIALIZE_INVALID', 'ZZZ[1]', null],
      ['SERIALIZE_INVALID', 'ZZZ[2]', FIXED_LINE_FIELD],
      ['FIELD_INVALID', 'ZZZ[3]', FIXED_LINE_FIELD],
    ]);
    const lines = fromLatin1(written.bytes).split('\n');
    expect(lines[0]).toBe(hdr('', '        ', '', ''));
    // A value that is not a number is written as given, right aligned.
    expect(lines[2]).toBe('LIN                  000000abc');
    expect(lines[3]).toBe('ZZZ kept');
  });
});

describe('fixed-width padding helpers (WP-105)', () => {
  const slot = (over: Partial<Slot>): Slot => ({
    address: 'f',
    start: 0,
    length: 6,
    pad: ' ',
    align: 'left',
    ...over,
  });
  const zeroN = slot({ type: 'N', pad: '0', align: 'right' });
  const zeroR = slot({ type: 'R', pad: '0', align: 'right', length: 8 });

  it('AC2 section-9 reads blank and all-pad columns as no value', () => {
    expect(stripValue(slot({}), '      ', '.')).toBeUndefined();
    expect(stripValue(slot({}), '', '.')).toBeUndefined();
    expect(stripValue(slot({ pad: '*' }), '******', '.')).toBeUndefined();
    expect(stripValue(zeroN, '      ', '.')).toBeUndefined();
  });

  it('AC2 section-9 right alignment strips leading pad, left alignment trailing pad', () => {
    expect(stripValue(slot({ align: 'right' }), '   abc', '.')).toBe('abc');
    expect(stripValue(slot({ align: 'right' }), 'ab    ', '.')).toBe('ab    ');
    expect(stripValue(slot({}), ' ab   ', '.')).toBe(' ab');
  });

  it('AC2 section-9 zero-filled numbers keep their sign and one zero', () => {
    expect(stripValue(zeroN, '000000', '.')).toBe('0');
    expect(stripValue(zeroN, '-00042', '.')).toBe('-42');
    expect(stripValue(zeroN, '123456', '.')).toBe('123456');
    expect(stripValue(zeroR, '00000.50', '.')).toBe('0.50');
    expect(stripValue(zeroR, '-0001,25', ',')).toBe('-1,25');
    expect(fillValue(zeroN, '-42', '.')).toEqual({ text: '-00042' });
    expect(fillValue(zeroR, '-1,25', ',')).toEqual({ text: '-0001,25' });
    expect(fillValue(zeroN, '0', '.')).toEqual({ text: '000000' });
  });

  it('AC2 section-9 numbers in space-padded fields are formatted through WP-103', () => {
    const n2 = slot({ type: 'N', decimals: 2, align: 'right' });
    expect(fillValue(n2, '+00150', '.')).toEqual({ text: '   150' });
    expect(fillValue(slot({ type: 'R' }), '1.50', '.')).toEqual({ text: '1.5   ' });
    expect(fillValue(slot({ type: 'R' }), 'x', '.')).toEqual({
      text: 'x     ',
      problem: 'badNumber',
    });
    expect(fillValue(slot({ pad: '_' }), 'abcdefg', '.')).toEqual({
      text: '      ',
      problem: 'tooLong',
    });
  });
});

describe('fixed-width layout (WP-105)', () => {
  const doc = (change: (d: GrammarDocument) => GrammarDocument): GrammarDocument =>
    change(structuredClone(fixedDoc));

  it('section-9 a grammar without syntax.recordId is GRAMMAR_INVALID', () => {
    const { recordId: _, ...syntax } = fixedDoc.syntax ?? {};
    expect(() => fixedLayout(doc((d) => ({ ...d, syntax })))).toThrow(
      expect.objectContaining({ code: 'GRAMMAR_INVALID' }),
    );
  });

  it('section-9 two records with the same record id value are GRAMMAR_INVALID', () => {
    const records = { ...fixedDoc.records, LIN: { ...fixedDoc.records?.LIN, recordId: 'HDR' } };
    expect(() => fixedLayout(doc((d) => ({ ...d, records })))).toThrow(
      expect.objectContaining({ code: 'GRAMMAR_INVALID' }),
    );
  });

  it('section-9 a field without start and length is GRAMMAR_INVALID', () => {
    const records = {
      X: { fields: [{ id: 'a', type: 'AN' as const }] },
    };
    expect(() => fixedLayout(doc((d) => ({ ...d, records })))).toThrow(
      expect.objectContaining({ code: 'GRAMMAR_INVALID' }),
    );
  });

  it('REQ-CON-003 SPEC-Q-183 node bounds count the groups a record opens as their first record', () => {
    const records = {
      AAA: { fields: [{ id: 'a', type: 'AN' as const, start: 4, length: 2 }] },
      BBB: { fields: [{ id: 'b', type: 'AN' as const, start: 4, length: 9 }] },
      CCC: { fields: [] },
    };
    const structure = [
      { record: 'AAA' },
      {
        group: 'G1',
        children: [
          { group: 'G2', children: [{ record: 'BBB' }, { record: 'AAA' }] },
          { group: 'G3', children: [{ record: 'CCC' }] },
        ],
      },
    ];
    const layout = fixedLayout(doc((d) => ({ ...d, records, structure })));
    expect(Object.fromEntries(layout.nodeBound)).toEqual({ AAA: 1, BBB: 3, CCC: 2 });
    expect(layout.maxWidth).toBe(12);
  });

  it('SPEC-Q-162 defaults: pad space, left aligned, record id from the record key; cached per grammar', () => {
    const records = {
      ABC: { fields: [{ id: 'a', type: 'N' as const, start: 4, length: 2 }] },
    };
    const grammar = doc((d) => ({ ...d, syntax: { recordId: { start: 1, length: 3 } }, records }));
    const layout = fixedLayout(grammar);
    expect(fixedLayout(grammar)).toBe(layout);
    expect(layout.byRecordId.get('ABC')?.fields[0]?.slot).toMatchObject({
      pad: ' ',
      align: 'left',
    });
    expect(layout.charset.id).toBe('UTF-8');
    expect(layout.decimalMark).toBe('.');
    expect(layout.lengthSeverity).toBe('error');
  });
});
