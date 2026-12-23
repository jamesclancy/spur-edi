import * as fc from 'fast-check';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import { ByteCounter } from '../src/codecs/csv/bytes.ts';
import { csvDialect } from '../src/codecs/csv/dialect.ts';
import { tokenizeCsv } from '../src/codecs/csv/tokenizer.ts';
import { CsvWriter } from '../src/codecs/csv/writer.ts';
import { IssueLog } from '../src/codecs/issue-log.ts';
import {
  CodecRegistry,
  createCodecRegistry,
  csvCodec,
  type Node,
  parseDocument,
  serializeDocument,
  treeEquals,
} from '../src/index.ts';
import { csvItemsGrammar, csvOrderGrammar } from './csv-grammar.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const registry = new CodecRegistry().register(csvCodec);

type Grammar = ReturnType<typeof csvOrderGrammar>;

function parse(text: string | Uint8Array, grammar: Grammar = csvOrderGrammar()) {
  return parseDocument(typeof text === 'string' ? enc.encode(text) : text, grammar, { registry });
}

function write(tree: Node, grammar: Grammar = csvOrderGrammar()) {
  const written = serializeDocument(tree, grammar, { registry });
  return { text: dec.decode(written.bytes), bytes: written.bytes, issues: written.issues };
}

const ORDER =
  'HDR,PO-1,20261221,ACME Buyer|Springfield\r\n' +
  'LIN,1,WIDGET-9,4,12.50\r\n' +
  'LIN,2,GADGET-3,12.5\r\n' +
  'HDR,PO-2,20261222,Other Buyer\r\n' +
  'LIN,1,BOLT-1,100\r\n';

const ORDER_TREE: Node = {
  rec: 'acme_order_v1',
  f: {},
  c: [
    {
      rec: 'ORDER',
      f: {},
      c: [
        {
          rec: 'HDR',
          f: {
            recordType: 'HDR',
            orderNumber: 'PO-1',
            orderDate: '20261221',
            buyer: { name: 'ACME Buyer', city: 'Springfield' },
          },
        },
        {
          rec: 'LIN',
          f: {
            recordType: 'LIN',
            lineNumber: '1',
            item: 'WIDGET-9',
            quantity: '4',
            unitPrice: '12.50',
          },
        },
        {
          rec: 'LIN',
          f: { recordType: 'LIN', lineNumber: '2', item: 'GADGET-3', quantity: '12.5' },
        },
      ],
    },
    {
      rec: 'ORDER',
      f: {},
      c: [
        {
          rec: 'HDR',
          f: {
            recordType: 'HDR',
            orderNumber: 'PO-2',
            orderDate: '20261222',
            buyer: { name: 'Other Buyer' },
          },
        },
        { rec: 'LIN', f: { recordType: 'LIN', lineNumber: '1', item: 'BOLT-1', quantity: '100' } },
      ],
    },
  ],
};

/** Fields of the header record of order `n` of a tree, for tests that change them. */
function headerOf(tree: Node, n: number): Record<string, unknown> {
  const order = (tree.c ?? [])[n];
  return ((order?.c ?? [])[0] as Node).f as Record<string, unknown>;
}

const ITEMS_TREE = (...rows: Array<Node['f']>): Node => ({
  rec: 'acme_items_v1',
  f: {},
  c: rows.map((f) => ({ rec: 'ITEM', f })),
});

describe('CSV codec (WP-104)', () => {
  it('REQ-GRM-014 the codec is registered in createCodecRegistry', () => {
    expect(createCodecRegistry().get('csv')).toBe(csvCodec);
  });

  describe('AC1 header handling', () => {
    it('AC1 section-9 header: true skips the first line on read and writes it on serialize', () => {
      const input = 'sku,description,quantity,price\r\nA-1,Bolt,4,1.50\r\nA-2,Nut\r\n';
      const parsed = parse(input, csvItemsGrammar());
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(
        ITEMS_TREE(
          { sku: 'A-1', description: 'Bolt', quantity: '4', price: '1.50' },
          { sku: 'A-2', description: 'Nut' },
        ),
      );
      expect(write(parsed.tree, csvItemsGrammar()).text).toBe(input);
    });

    it('AC1 section-9 header: true ignores the text of the header row', () => {
      const parsed = parse('SKU;whatever\nA-1\n', csvItemsGrammar());
      expect(parsed.tree).toEqual(ITEMS_TREE({ sku: 'A-1' }));
    });

    it('AC1 section-9 header: false reads every line as data and writes no header', () => {
      const grammar = csvItemsGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, header: false },
      }));
      const input = 'sku,description\r\nA-1,Bolt\r\n';
      const parsed = parse(input, grammar);
      expect(parsed.tree).toEqual(
        ITEMS_TREE({ sku: 'sku', description: 'description' }, { sku: 'A-1', description: 'Bolt' }),
      );
      expect(write(parsed.tree, grammar).text).toBe(input);
    });

    it('AC1 section-9 the header row is written even for an empty document', () => {
      expect(write(ITEMS_TREE(), csvItemsGrammar()).text).toBe(
        'sku,description,quantity,price\r\n',
      );
    });
  });

  describe('AC2 quoting', () => {
    it('AC2 section-9 parses quoted fields with delimiters, doubled quotes and line breaks', () => {
      const input = 'sku,description\r\n"A,1","say ""hi""\r\nnext line","x"\nB-2,"a\nb"\n';
      const parsed = parse(input, csvItemsGrammar());
      expect(parsed.issues.filter((i) => i.code === 'PARSE_SYNTAX')).toEqual([]);
      const rows = (parsed.tree.c ?? []).map((n) => n.f);
      expect(rows[0]).toMatchObject({ sku: 'A,1', description: 'say "hi"\r\nnext line' });
      expect(rows[1]).toEqual({ sku: 'B-2', description: 'a\nb' });
    });

    it('AC2 SPEC-Q-158 blank lines are skipped, line numbers still count them', () => {
      const parsed = parse('HDR,PO-1\r\n\r\n\nLIN,1\nQQQ\n');
      expect(parsed.tree.c?.[0]?.c).toHaveLength(3);
      expect(parsed.issues.find((i) => i.kind === 'record.unknown')?.segment).toBe(5);
    });

    it('AC2 section-9 re-quotes only fields that need it on write', () => {
      const tree = ITEMS_TREE(
        { sku: 'A,1', description: 'say "hi"' },
        { sku: 'B', description: 'two\nlines' },
        { sku: 'C', description: 'cr\ronly' },
        { sku: 'plain "inner', description: 'ok' },
      );
      expect(write(tree, csvItemsGrammar()).text).toBe(
        'sku,description,quantity,price\r\n' +
          '"A,1","say ""hi"""\r\n' +
          'B,"two\nlines"\r\n' +
          'C,"cr\ronly"\r\n' +
          '"plain ""inner",ok\r\n',
      );
    });

    it('AC2 section-9 honours a custom delimiter ; and quote character from the grammar', () => {
      const grammar = csvItemsGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, delimiter: ';', quote: "'" },
      }));
      const input = "sku;description;quantity;price\r\n'A;1';'it''s, \"fine\"';3\r\n";
      const parsed = parse(input, grammar);
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(
        ITEMS_TREE({ sku: 'A;1', description: 'it\'s, "fine"', quantity: '3' }),
      );
      expect(write(parsed.tree, grammar).text).toBe(input);
    });

    it('AC2 a quote inside an unquoted field is text; writing quotes the field', () => {
      const parsed = parse('sku\r\nab"c\r\n', csvItemsGrammar());
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(ITEMS_TREE({ sku: 'ab"c' }));
      expect(write(parsed.tree, csvItemsGrammar()).text).toContain('"ab""c"\r\n');
    });

    it('AC2 REQ-GRM-004 text after a closing quote is PARSE_SYNTAX with line and offset, and kept', () => {
      const parsed = parse('sku\r\n"ab"cd,x\r\n', csvItemsGrammar());
      expect(parsed.issues).toEqual([
        expect.objectContaining({ code: 'PARSE_SYNTAX', segment: 2, offset: 9 }),
      ]);
      expect(parsed.tree).toEqual(ITEMS_TREE({ sku: 'abcd', description: 'x' }));
    });
  });

  describe('AC3 record-type column', () => {
    it('AC3 section-9 recordIdColumn 1 maps H and L lines to records and groups', () => {
      const parsed = parse(ORDER);
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(ORDER_TREE);
    });

    it('AC3 REQ-GRM-006 writes the order tree back byte for byte', () => {
      const written = write(ORDER_TREE);
      expect(written.issues).toEqual([]);
      expect(written.text).toBe(ORDER);
    });

    it('AC3 REQ-GRM-004 an unknown record id is PARSE_STRUCTURE with line and byte offset', () => {
      const input = 'HDR,PO-1,20261221\nLIN,1,A,1\nXYZ,9\nLIN,2,B,2\n';
      const parsed = parse(input);
      const unknown = parsed.issues.find((i) => i.kind === 'record.unknown');
      expect(unknown).toMatchObject({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        recordId: 'XYZ',
        segment: 3,
        offset: input.indexOf('XYZ'),
      });
      expect(unknown?.nodePath).toBeDefined();
    });

    it('AC3 REQ-GRM-004 byte offsets count UTF-8 bytes, not characters', () => {
      const input = 'HDR,PO-é€😀,20261221\nZZZ\n';
      const unknown = parse(input).issues.find((i) => i.kind === 'record.unknown');
      expect(unknown?.offset).toBe(enc.encode('HDR,PO-é€😀,20261221\n').length);
    });

    it('AC3 the record id column is written from the node, whatever its field holds', () => {
      const tree: Node = {
        rec: 'acme_order_v1',
        f: {},
        c: [
          {
            rec: 'ORDER',
            f: {},
            c: [
              { rec: 'HDR', f: { orderNumber: 'PO-9' } },
              { rec: 'LIN', f: { recordType: 'XXX', lineNumber: '1' } },
            ],
          },
        ],
      };
      expect(write(tree).text).toBe('HDR,PO-9\r\nLIN,1\r\n');
    });

    it('AC3 a line without a record id is PARSE_STRUCTURE and skipped', () => {
      const parsed = parse('HDR,PO-1\n,1,A\nLIN,1,A,1\n');
      expect(parsed.issues).toEqual([
        expect.objectContaining({ code: 'PARSE_STRUCTURE', segment: 2, offset: 9 }),
      ]);
      expect(parsed.tree.c?.[0]?.c).toHaveLength(2);
    });

    it('AC3 columns past the record fields are reported by strictness and kept as _<n>', () => {
      const input = 'HDR,PO-1,20261221,B,,EXTRA\r\nLIN,1,A,1,,X\r\n';
      const parsed = parse(input);
      expect(parsed.issues.map((i) => [i.code, i.severity, i.field, i.segment])).toEqual([
        ['PARSE_STRUCTURE', 'error', '_6', 1],
        ['PARSE_STRUCTURE', 'error', '_6', 2],
      ]);
      expect(parsed.tree.c?.[0]?.c?.[0]?.f).toMatchObject({ _6: 'EXTRA' });
      expect(write(parsed.tree).text).toBe(input);
      const warn = csvOrderGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, strictness: { unknownRecord: 'warn' } },
      }));
      expect(parse(input, warn).issues.every((i) => i.severity === 'warning')).toBe(true);
    });

    it('AC3 unknown records keep their cells and write them back', () => {
      const input = 'HDR,PO-1\r\nLIN,1,A,1\r\nXYZ,a,b\r\n';
      const parsed = parse(input);
      expect(write(parsed.tree).text).toBe(input);
    });

    it('AC3 a structure with several records needs recordIdColumn', () => {
      const grammar = csvOrderGrammar((doc) => {
        const { recordIdColumn: _, ...syntax } = doc.syntax ?? {};
        return { ...doc, syntax };
      });
      expect(() => parse('HDR\n', grammar)).toThrow(/needs recordIdColumn/);
    });
  });

  describe('AC4 syntax errors', () => {
    it('AC4 REQ-GRM-004 an unterminated quoted field is PARSE_SYNTAX with line and byte offset', () => {
      const input = 'HDR,PO-1,20261221\r\nLIN,1,"WIDGET\r\n9,4\r\n';
      const parsed = parse(input);
      const syntax = parsed.issues.filter((i) => i.code === 'PARSE_SYNTAX');
      expect(syntax).toEqual([
        expect.objectContaining({
          severity: 'error',
          segment: 2,
          offset: input.indexOf('"WIDGET'),
        }),
      ]);
      expect(syntax[0]?.message).toMatch(/line 2/);
    });

    it('AC4 REQ-GRM-009 bytes the charset does not define are PARSE_SYNTAX', () => {
      const parsed = parse(
        Uint8Array.from([0x48, 0xff, 0x0a]),
        csvOrderGrammar((doc) => ({
          ...doc,
          syntax: { ...doc.syntax, charset: 'UNOA' },
        })),
      );
      expect(parsed.issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', severity: 'error' });
    });
  });

  describe('REQ-GRM-004 decode errors carry a byte offset (WP-112)', () => {
    const utf8 = csvOrderGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, charset: 'UTF-8' },
    }));
    const utf16 = csvOrderGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, charset: 'UTF-16LE' },
    }));
    it.each([
      [
        'an invalid UTF-8 byte after multi-byte text',
        [...enc.encode('HDR,é€'), 0xff, 0x0a],
        utf8,
        9,
      ],
      [
        'an invalid UTF-8 byte after a byte order mark',
        [0xef, 0xbb, 0xbf, 0x41, 0xc3, 0x0a],
        utf8,
        4,
      ],
      ['a truncated UTF-16 code unit', [0x41, 0x00, 0x42], utf16, 2],
    ])('REQ-GRM-004 %s gives PARSE_SYNTAX at its byte offset', (_name, bytes, grammar, offset) => {
      const parsed = parse(Uint8Array.from(bytes), grammar);
      expect(parsed.issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', severity: 'error', offset });
    });
  });

  describe('REQ-GRM-009 charsets', () => {
    const latin1 = csvItemsGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, charset: 'ISO-8859-1' },
    }));

    it('REQ-GRM-009 reads and writes ISO-8859-1', () => {
      const input = Uint8Array.from([
        ...enc.encode('sku\r\nCAF'),
        0xc9,
        ...enc.encode(',cr'),
        0xe8,
        ...enc.encode('me\r\n'),
      ]);
      const parsed = parse(input, latin1);
      expect(parsed.tree).toEqual(ITEMS_TREE({ sku: 'CAFÉ', description: 'crème' }));
      const written = serializeDocument(parsed.tree, latin1, { registry });
      expect(Buffer.from(written.bytes).subarray(-12)).toEqual(Buffer.from(input).subarray(-12));
    });

    it('REQ-GRM-009 a character outside the charset is FIELD_INVALID on write and nothing is written', () => {
      const written = serializeDocument(ITEMS_TREE({ sku: 'A€' }), latin1, { registry });
      expect(written.bytes).toHaveLength(0);
      expect(written.issues).toEqual([
        expect.objectContaining({ code: 'FIELD_INVALID', recordId: 'ITEM', nodePath: 'ITEM[1]' }),
      ]);
    });

    it('REQ-GRM-009 a header field id outside the charset is FIELD_INVALID', () => {
      const ascii = csvItemsGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, charset: 'ascii' },
        records: { ITEM: { fields: [{ id: 'só', type: 'AN' }] } },
      }));
      const written = serializeDocument(ITEMS_TREE(), ascii, { registry });
      expect(written.bytes).toHaveLength(0);
      expect(written.issues[0]).toMatchObject({ code: 'FIELD_INVALID' });
    });

    describe('REQ-GRM-009 a U+FEFF that would start the document (SPEC-Q-209)', () => {
      const headerless = (charset: string) =>
        csvItemsGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset, header: false } }));

      it.each(['UTF-8', 'UTF-16LE', 'UTF-16BE', 'UTF-16'])(
        'REQ-GRM-009 is FIELD_INVALID on write in headerless %s and nothing is written, never lost silently',
        (charset) => {
          // Regression: '\uFEFFA' was written as EF BB BF 41 and read back as 'A' with no issue.
          const written = serializeDocument(ITEMS_TREE({ sku: '\uFEFFA' }), headerless(charset), {
            registry,
          });
          expect(written.bytes).toHaveLength(0);
          expect(written.issues).toEqual([
            expect.objectContaining({
              code: 'FIELD_INVALID',
              recordId: 'ITEM',
              nodePath: 'ITEM[1]',
              message: expect.stringContaining('byte order mark'),
            }),
          ]);
        },
      );

      it('REQ-GRM-009 a U+FEFF after the first cell, or after a header row, round trips', () => {
        const tree = ITEMS_TREE(
          { sku: 'A', description: '\uFEFFBolt' },
          { sku: '\uFEFFB', description: 'Nut' },
        );
        const grammar = headerless('UTF-8');
        const written = write(tree, grammar);
        expect(written.issues).toEqual([]);
        expect(parse(written.bytes, grammar).tree).toEqual(tree);
        const first = ITEMS_TREE({ sku: '\uFEFFA' });
        const withHeader = write(first, csvItemsGrammar());
        expect(withHeader.issues).toEqual([]);
        expect(parse(withHeader.bytes, csvItemsGrammar()).tree).toEqual(first);
      });
    });

    it('REQ-GRM-009 a UTF-8 byte order mark is skipped and counted in byte offsets', () => {
      const input = Uint8Array.from([0xef, 0xbb, 0xbf, ...enc.encode('HDR,PO-1\nQQQ\n')]);
      const parsed = parse(input);
      expect(parsed.tree.c?.[0]?.c?.[0]?.f).toEqual({ recordType: 'HDR', orderNumber: 'PO-1' });
      expect(parsed.issues.find((i) => i.kind === 'record.unknown')?.offset).toBe(12);
    });

    it('REQ-GRM-004 byte offsets for UTF-16, UTF-32 and other encodings', () => {
      expect(new ByteCounter('a😀b', 'utf-16le', 2).at(3)).toBe(8);
      expect(new ByteCounter('a😀b', 'utf-32be', 0).at(3)).toBe(8);
      expect(new ByteCounter('aé', 'iso-8859-1', 0).at(2)).toBe(2);
      const sjis = new ByteCounter('aあb', 'shift_jis', 0);
      expect(sjis.at(2)).toBe(3);
      expect(sjis.at(1)).toBe(3);
    });
  });

  describe('REQ-GRM-010 numbers, composites and repeats', () => {
    it('REQ-GRM-010 numbers are formatted through WP-103 by field type', () => {
      const tree = ITEMS_TREE(
        { sku: 'A', quantity: '007', price: '1.5' },
        { sku: 'B', price: '+2' },
      );
      const written = write(tree, csvItemsGrammar());
      expect(written.issues).toEqual([]);
      expect(written.text).toBe('sku,description,quantity,price\r\nA,,7,1.50\r\nB,,,2.00\r\n');
    });

    it('REQ-GRM-010 the decimal mark comes from the grammar', () => {
      const grammar = csvItemsGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, decimalMark: ',', delimiter: ';' },
      }));
      expect(write(ITEMS_TREE({ sku: 'A', price: '3,5' }), grammar).text).toBe(
        'sku;description;quantity;price\r\nA;;;3,50\r\n',
      );
    });

    it('REQ-GRM-010 an invalid number is FIELD_INVALID and written unchanged', () => {
      const written = write(
        ITEMS_TREE({ sku: 'A', price: '1.234', quantity: 'x' }),
        csvItemsGrammar(),
      );
      expect(written.text).toContain('A,,x,1.234\r\n');
      expect(written.issues.map((i) => [i.code, i.field])).toEqual([
        ['FIELD_INVALID', 'quantity'],
        ['FIELD_INVALID', 'price'],
      ]);
    });

    it('REQ-GRM-010 a grammar decimals value past the bound is not swallowed', () => {
      const grammar = csvItemsGrammar((doc) => ({
        ...doc,
        records: { ITEM: { fields: [{ id: 'n', type: 'N', decimals: 999 }] } },
      }));
      expect(() => write(ITEMS_TREE({ n: '1' }), grammar)).toThrow(/decimals/);
    });

    it('REQ-GRM-010 trailing empty columns and components are omitted; empty cells are absent', () => {
      const parsed = parse('HDR,PO-1,,|Springfield,,\r\nLIN,1,A,1\r\n');
      expect(parsed.tree.c?.[0]?.c?.[0]?.f).toEqual({
        recordType: 'HDR',
        orderNumber: 'PO-1',
        buyer: { city: 'Springfield' },
      });
      const tree = structuredClone(parsed.tree);
      headerOf(tree, 0).buyer = { name: 'N', city: '' };
      expect(write(tree).text).toBe('HDR,PO-1,,N\r\nLIN,1,A,1\r\n');
    });

    it('REQ-GRM-010 an all-empty composite cell is absent', () => {
      const parsed = parse('HDR,PO-1,,|\r\n');
      expect(parsed.tree.c?.[0]?.c?.[0]?.f).toEqual({ recordType: 'HDR', orderNumber: 'PO-1' });
    });

    it('REQ-GRM-010 extra components are reported and kept as _<n>', () => {
      const input = 'HDR,PO-1,,a|b|c\r\nLIN,1,A,1\r\n';
      const parsed = parse(input);
      expect(parsed.issues).toEqual([
        expect.objectContaining({ code: 'PARSE_STRUCTURE', field: 'buyer._3', segment: 1 }),
      ]);
      expect(parsed.tree.c?.[0]?.c?.[0]?.f.buyer).toEqual({ name: 'a', city: 'b', _3: 'c' });
      expect(write(parsed.tree).text).toBe(input);
    });

    it('REQ-GRM-010 composite values without a component separator', () => {
      const grammar = csvOrderGrammar((doc) => {
        const { separators: _, ...syntax } = doc.syntax ?? {};
        return { ...doc, syntax };
      });
      const parsed = parse('HDR,PO-1,,a|b\r\n', grammar);
      expect(parsed.tree.c?.[0]?.c?.[0]?.f.buyer).toEqual({ name: 'a|b' });
      const tree = structuredClone(parsed.tree);
      headerOf(tree, 0).buyer = { name: 'x', city: 'y' };
      const written = write(tree, grammar);
      expect(written.text).toBe('HDR,PO-1,,x\r\n');
      expect(written.issues).toEqual([
        expect.objectContaining({ code: 'FIELD_INVALID', field: 'buyer' }),
      ]);
    });

    it('REQ-GRM-010 a value holding the component separator is FIELD_INVALID', () => {
      const tree = structuredClone(ORDER_TREE);
      headerOf(tree, 0).buyer = { name: 'a|b' };
      const written = write(tree);
      expect(written.text.startsWith('HDR,PO-1,20261221,a|b\r\n')).toBe(true);
      expect(written.issues).toEqual([
        expect.objectContaining({ code: 'FIELD_INVALID', field: 'buyer' }),
      ]);
    });

    const repeating = csvItemsGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, separators: { component: ':', repetition: '^' } },
      records: {
        ITEM: {
          fields: [
            { id: 'sku', type: 'AN' },
            { id: 'tags', type: 'AN', repeat: 5 },
            {
              id: 'dims',
              repeat: 3,
              composite: [
                { id: 'w', type: 'R' },
                { id: 'h', type: 'R' },
              ],
            },
          ],
        },
      },
    }));

    it('REQ-GRM-010 repeats split on the repetition separator; repeated composites use id[n]', () => {
      const input = 'sku,tags,dims\r\nA,x^^y,1:2^^3\r\nB,^,\r\n';
      const parsed = parse(input, repeating);
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(
        ITEMS_TREE(
          { sku: 'A', tags: ['x', '', 'y'], 'dims[1]': { w: '1', h: '2' }, 'dims[3]': { w: '3' } },
          { sku: 'B' },
        ),
      );
      expect(write(parsed.tree, repeating).text).toBe('sku,tags,dims\r\nA,x^^y,1:2^^3\r\nB\r\n');
    });

    it('REQ-GRM-010 a repeat without a repetition separator writes the first and reports', () => {
      const plain = csvItemsGrammar();
      const written = write(ITEMS_TREE({ sku: 'A', description: ['a', 'b'] }), plain);
      expect(written.text).toContain('A,a\r\n');
      expect(written.issues).toEqual([
        expect.objectContaining({ code: 'FIELD_INVALID', field: 'description' }),
      ]);
    });

    it('REQ-GRM-010 a repetition holding the separator is FIELD_INVALID', () => {
      const written = write(ITEMS_TREE({ sku: 'A', tags: ['a^b'] }), repeating);
      expect(written.issues).toEqual([
        expect.objectContaining({ code: 'FIELD_INVALID', field: 'tags' }),
      ]);
    });
  });

  describe('serialize: values the grammar cannot place', () => {
    it('reports fields of the wrong shape and undefined keys, and keeps empty records as a line', () => {
      const tree = ITEMS_TREE({ sku: { a: 'b' }, extra: 'x', _1: 'y' }, {});
      const written = write(tree, csvItemsGrammar());
      expect(written.text).toBe('sku,description,quantity,price\r\n""\r\n""\r\n');
      expect(written.issues.map((i) => [i.code, i.field])).toEqual([
        ['SERIALIZE_INVALID', 'sku'],
        ['SERIALIZE_INVALID', 'extra'],
        ['SERIALIZE_INVALID', '_1'],
      ]);
    });

    it('reports composite values of the wrong shape and undefined components', () => {
      const tree = structuredClone(ORDER_TREE);
      headerOf(tree, 0).buyer = 'flat';
      headerOf(tree, 1).buyer = {
        name: 'n',
        bad: 'x',
        _1: 'z',
      };
      const written = write(tree);
      expect(written.issues.map((i) => [i.code, i.field])).toEqual([
        ['SERIALIZE_INVALID', 'buyer'],
        ['SERIALIZE_INVALID', 'buyer.bad'],
        ['SERIALIZE_INVALID', 'buyer._1'],
      ]);
    });

    it('a record without field definitions writes an empty header and only its id', () => {
      const writer = new CsvWriter(
        csvDialect({
          grammar: 1,
          editype: 'csv',
          messageType: 'bare',
          version: 1,
          syntax: { header: true },
          structure: [{ record: 'R' }],
          records: { R: {} },
        }),
      );
      expect(dec.decode(writer.write(ITEMS_TREE({ a: 'x' })))).toBe('\r\n""\r\n');
      const empty = new CsvWriter(
        csvDialect({
          grammar: 1,
          editype: 'csv',
          messageType: 'none',
          version: 1,
          syntax: { header: true, recordIdColumn: 1 },
        }),
      );
      expect(dec.decode(empty.write({ rec: 'none', f: {} }))).toBe('\r\n');
    });
  });

  describe('dialect checks', () => {
    it.each([
      ['a delimiter equal to the quote', { delimiter: "'", quote: "'" }],
      ['an LF delimiter', { delimiter: '\n' }],
      ['a CR delimiter', { delimiter: '\r' }],
      ['an LF quote', { quote: '\n' }],
    ])('section-9 a dialect with %s is GRAMMAR_INVALID', (_name, syntax) => {
      expect(() =>
        csvDialect({
          grammar: 1,
          editype: 'csv',
          messageType: 'bad',
          version: 1,
          syntax,
          structure: [{ record: 'R' }],
          records: { R: {} },
        }),
      ).toThrow(expect.objectContaining({ code: 'GRAMMAR_INVALID' }));
    });
  });

  describe('REQ-GRM-005 streaming', () => {
    it('REQ-GRM-005 records are produced lazily, one line at a time', () => {
      const grammar = csvItemsGrammar();
      const result = csvCodec.tokenize(enc.encode('sku\nA\nB\n"open'), grammar);
      const iterator = result.records[Symbol.iterator]();
      expect(iterator.next().value).toMatchObject({ id: 'ITEM', segment: 2, offset: 4 });
      expect(result.issues).toEqual([]);
      expect(iterator.next().value).toMatchObject({ id: 'ITEM', segment: 3 });
      iterator.next();
      expect(result.issues).toHaveLength(1);
    });

    /** Milliseconds to tokenize `text` once, which must hold one line. */
    function tokenizeTime(text: string): number {
      const started = performance.now();
      let lines = 0;
      for (const _ of tokenizeCsv(
        text,
        { delimiter: ',', quote: '"' },
        new ByteCounter(text, 'utf-8', 0),
        new IssueLog(),
      )) {
        lines++;
      }
      const elapsed = performance.now() - started;
      expect(lines).toBe(1);
      return elapsed;
    }

    it('REQ-GRM-005 tokenize time grows linearly on one long line of quoted cells and doubled quotes', () => {
      // Eight times the input: quadratic scanning takes about 64x as long, linear about 8x. Runs
      // alternate between the sizes and keep the best of each, so both see the same load; the
      // limit of 24x leaves room for noise on a shared machine.
      const cells = (count: number) => `${'"a",'.repeat(count)}"a"`;
      const quotes = (count: number) => `"${'""'.repeat(count)}"`;
      for (const make of [cells, quotes]) {
        const smallText = make(100_000);
        const largeText = make(800_000);
        let small = Number.POSITIVE_INFINITY;
        let large = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 5; run++) {
          small = Math.min(small, tokenizeTime(smallText));
          large = Math.min(large, tokenizeTime(largeText));
        }
        expect(large / Math.max(small, 1)).toBeLessThan(24);
      }
    });
  });

  describe('AC5 round trip', () => {
    it('REQ-GRM-006 csv canonical round trip is byte-equal', () => {
      const parsed = parse(ORDER);
      expect(Buffer.from(write(parsed.tree).bytes).equals(Buffer.from(ORDER))).toBe(true);
    });

    it('REQ-GRM-006 LF input is semantically equal after a round trip', () => {
      const lf = ORDER.replaceAll('\r\n', '\n');
      const parsed = parse(lf);
      const again = parse(write(parsed.tree).bytes);
      expect(treeEquals(again.tree, parsed.tree)).toBe(true);
    });

    it('REQ-GRM-006 property: any cell text survives write then read', () => {
      const grammar = csvItemsGrammar((doc) => ({
        ...doc,
        records: {
          ITEM: {
            fields: [
              { id: 'a', type: 'AN' },
              { id: 'b', type: 'AN' },
            ],
          },
        },
      }));
      const cell = fc.string({ unit: fc.constantFrom('a', ',', '"', '\r', '\n', ' ', 'é', '😀') });
      fc.assert(
        fc.property(fc.array(fc.tuple(cell, cell), { maxLength: 5 }), (rows) => {
          const tree = ITEMS_TREE(
            ...rows.map(([a, b]) => {
              const f: Record<string, string> = {};
              if (a !== '') f.a = a;
              if (b !== '') f.b = b;
              return f;
            }),
          );
          const written = serializeDocument(tree, grammar, { registry });
          const parsed = parseDocument(written.bytes, grammar, { registry });
          expect(parsed.issues).toEqual([]);
          expect(parsed.tree).toEqual(tree);
        }),
      );
    });
  });
});

describe('WP-119 plain UTF-16 input without a byte order mark is big-endian (SPEC-Q-210)', () => {
  const withCharset = (charset: string) =>
    csvOrderGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset } }));
  const items = (charset: string) =>
    csvItemsGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset } }));
  const be = (text: string) => Uint8Array.from(iconv.encode(text, 'utf-16be'));
  const le = (text: string) => Uint8Array.from(iconv.encode(text, 'utf-16le'));
  // U+4E00 is 4E 00 in big-endian, which looks like little-endian ASCII to iconv-lite's guess.
  const CJK = '一'.repeat(60);
  const CJK_ITEMS = `sku,description\r\n${CJK},Bolt\r\nA-2,Nut\r\n`;
  const CJK_TREE = ITEMS_TREE(
    { sku: CJK, description: 'Bolt' },
    { sku: 'A-2', description: 'Nut' },
  );

  it('WP-119 AC1 REQ-GRM-009 a BOM-less big-endian UTF-16 file parses', () => {
    const parsed = parse(be(ORDER), withCharset('UTF-16'));
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('WP-119 AC1 REQ-GRM-009 big-endian text iconv-lite would guess as little-endian still parses', () => {
    // Regression: iconv-lite's plain utf-16 counted the 4E 00 pairs as ASCII and read it as LE.
    expect(iconv.decode(Buffer.from(be(CJK_ITEMS)), 'utf-16')).not.toBe(CJK_ITEMS);
    const parsed = parse(be(CJK_ITEMS), items('UTF-16'));
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(CJK_TREE);
  });

  it('WP-119 AC1 REQ-GRM-009 BOM-less little-endian input gives parse errors, never read as LE', () => {
    const parsed = parse(le(ORDER), withCharset('UTF-16'));
    expect(parsed.issues.length).toBeGreaterThan(0);
    expect(parsed.issues.some((i) => i.severity === 'error')).toBe(true);
    expect(parsed.tree).not.toEqual(ORDER_TREE);
  });

  it('WP-119 AC1 REQ-GRM-004 byte offsets count two bytes a unit in big-endian input', () => {
    const input = 'HDR,PO-1\nQQQ\n';
    const parsed = parse(be(input), withCharset('UTF-16'));
    expect(parsed.issues.find((i) => i.kind === 'record.unknown')?.offset).toBe(
      2 * input.indexOf('QQQ'),
    );
  });

  it.each(['UTF-16', 'UTF-16LE', 'UTF-16BE'])(
    'WP-119 AC3 REQ-GRM-009 a BOM in either order decides the order in a %s grammar',
    (charset) => {
      for (const bytes of [be(`\uFEFF${CJK_ITEMS}`), le(`\uFEFF${CJK_ITEMS}`)]) {
        const parsed = parse(bytes, items(charset));
        expect(parsed.issues).toEqual([]);
        expect(parsed.tree).toEqual(CJK_TREE);
      }
    },
  );

  it('WP-119 AC3 REQ-GRM-009 UTF-16LE and UTF-16BE grammars read BOM-less files as before', () => {
    expect(parse(le(CJK_ITEMS), items('UTF-16LE')).tree).toEqual(CJK_TREE);
    expect(parse(be(CJK_ITEMS), items('UTF-16BE')).tree).toEqual(CJK_TREE);
    expect(parse(le(ORDER), withCharset('UTF-16LE')).tree).toEqual(ORDER_TREE);
    expect(parse(be(ORDER), withCharset('UTF-16BE')).tree).toEqual(ORDER_TREE);
  });

  it('WP-119 AC3 REQ-GRM-009 written UTF-16 output still reads back through its BOM', () => {
    const written = write(ORDER_TREE, withCharset('UTF-16'));
    expect(written.issues).toEqual([]);
    expect(parse(written.bytes, withCharset('UTF-16')).tree).toEqual(ORDER_TREE);
  });
});
