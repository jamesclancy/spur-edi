import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  createCodecRegistry,
  createJsonCodec,
  JSON_ITEM,
  JSON_TYPES_FIELD,
  jsonCodec,
  MAX_JSON_DEPTH,
  MAX_TREE_DEPTH,
  MAX_TREE_NODES,
  type Node,
  parseDocument,
  parseJsonSchemaless,
  parseTree,
  serializeDocument,
  treeEquals,
  writeJsonSchemaless,
} from '../src/index.ts';
import { acmeGrammar } from './json-grammar.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (text: string): Uint8Array => enc.encode(text);
const registry = new CodecRegistry().register(jsonCodec);

const ORDER =
  '{"header":{"orderNumber":"PO-1","orderDate":"2026-12-21","buyer":{"id":"B-7","name":"ACME Buyer"}},' +
  '"lines":[{"lineNumber":1,"item":"WIDGET-9","quantity":4},{"lineNumber":2,"item":"GADGET-3","quantity":12.5}]}';

const ORDER_TREE: Node = {
  rec: 'acme_order_v1',
  f: {},
  c: [
    {
      rec: 'header',
      f: { orderNumber: 'PO-1', orderDate: '2026-12-21', buyer: { id: 'B-7', name: 'ACME Buyer' } },
    },
    {
      rec: 'lines',
      f: {},
      c: [{ rec: 'line', f: { lineNumber: '1', item: 'WIDGET-9', quantity: '4' } }],
    },
    {
      rec: 'lines',
      f: {},
      c: [{ rec: 'line', f: { lineNumber: '2', item: 'GADGET-3', quantity: '12.5' } }],
    },
  ],
};

function parse(text: string | Uint8Array, grammar = acmeGrammar()) {
  return parseDocument(typeof text === 'string' ? bytes(text) : text, grammar, { registry });
}

describe('JSON codec, grammar-driven (WP-106)', () => {
  it('AC1 section-9 parses the sample order into records, groups and repeated lines', () => {
    const parsed = parse(ORDER);
    expect(parsed.issues).toEqual([]);
    expect(treeEquals(parsed.tree, ORDER_TREE)).toBe(true);
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('AC1 section-9 serializes the order tree to the expected bytes', () => {
    const written = serializeDocument(ORDER_TREE, acmeGrammar(), { registry });
    expect(written.issues).toEqual([]);
    expect(dec.decode(written.bytes)).toBe(ORDER);
  });

  it('AC1 a single-element array still writes as an array for a repeating group', () => {
    const tree: Node = { ...ORDER_TREE, c: (ORDER_TREE.c as Node[]).slice(0, 2) };
    const text = dec.decode(serializeDocument(tree, acmeGrammar(), { registry }).bytes);
    expect(text).toContain('"lines":[{"lineNumber":1,');
  });

  it('AC3 REQ-CON-005 REQ-GRM-006 keeps every digit of a long number', () => {
    const big = '12345678901234567890.123456789';
    const input = ORDER.replace('"quantity":4', `"quantity":${big}`);
    const parsed = parse(input);
    expect(parsed.tree.c?.[1]?.c?.[0]?.f.quantity).toBe(big);
    expect(dec.decode(serializeDocument(parsed.tree, acmeGrammar(), { registry }).bytes)).toBe(
      input,
    );
  });

  it('AC4 REQ-GRM-004 invalid JSON yields PARSE_SYNTAX with line and byte offset', () => {
    const parsed = parse('{\n  "header": {\n    "orderNumber": "PO-1",\n  }\n}');
    const syntax = parsed.issues.filter((i) => i.code === 'PARSE_SYNTAX');
    expect(syntax).toHaveLength(1);
    expect(syntax[0]).toMatchObject({ severity: 'error', segment: 4, offset: 45 });
    expect(syntax[0]?.message).toContain('line 4');
  });

  it('AC4 REQ-GRM-004 an unknown key in a record yields PARSE_STRUCTURE with node path', () => {
    const parsed = parse(ORDER.replace('"item":"GADGET-3"', '"item":"GADGET-3","colour":"red"'));
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        recordId: 'line',
        nodePath: 'lines[2]/line[1]',
        field: 'colour',
        segment: 1,
      }),
    ]);
    // The value is kept, so nothing is lost; it is written back after the known fields.
    const line = parsed.tree.c?.[2]?.c?.[0];
    expect(line?.f.colour).toBe('red');
    const out = dec.decode(serializeDocument(parsed.tree, acmeGrammar(), { registry }).bytes);
    expect(out).toContain('"quantity":12.5,"colour":"red"}');
  });

  it('AC4 REQ-GRM-004 an unknown top-level key yields PARSE_STRUCTURE with node path', () => {
    const scalar = parse(ORDER.replace('{"header"', '{"note":"x","header"'));
    expect(scalar.issues).toEqual([
      expect.objectContaining({ code: 'PARSE_STRUCTURE', severity: 'error', nodePath: 'note[1]' }),
    ]);
    const object = parse(ORDER.replace('{"header"', '{"extra":{"a":"1"},"header"'));
    expect(object.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        recordId: 'extra',
        nodePath: 'extra[1]',
      }),
    ]);
    // The unknown object stays in the root, the object it came from.
    expect(object.tree.c?.[0]).toEqual({ rec: 'extra', f: { a: '1' } });
    expect(object.tree.c?.filter((n) => n.rec === 'extra')).toHaveLength(1);
    for (const group of object.tree.c?.filter((n) => n.rec === 'lines') ?? []) {
      expect(group.c?.map((n) => n.rec)).toEqual(['line']);
    }
  });

  it('AC5 REQ-GRM-006 REQ-GRM-004 an unknown root object stays at the root through a round trip', () => {
    const warn = acmeGrammar((doc) => {
      doc.syntax = { ...doc.syntax, strictness: { unknownRecord: 'warn' } };
      return doc;
    });
    const input = ORDER.replace('{"header"', '{"extra":{"a":"1"},"header"');
    const first = parse(input, warn);
    expect(first.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'warning',
        recordId: 'extra',
        nodePath: 'extra[1]',
      }),
    ]);
    const written = dec.decode(serializeDocument(first.tree, warn, { registry }).bytes);
    expect(written).toBe(`${ORDER.slice(0, -1)},"extra":{"a":"1"}}`);
    const second = parse(written, warn);
    expect(second.issues).toEqual(first.issues.map((i) => ({ ...i, offset: expect.any(Number) })));
    expect(treeEquals(second.tree, first.tree)).toBe(true);
    // Canonical output (unknown members after the known ones) is byte-equal after a round trip.
    expect(dec.decode(serializeDocument(second.tree, warn, { registry }).bytes)).toBe(written);
  });

  it('AC4 REQ-GRM-004 unknownRecord: warn downgrades unknown keys to warnings', () => {
    const warn = acmeGrammar((doc) => {
      doc.syntax = { ...doc.syntax, strictness: { unknownRecord: 'warn' } };
      return doc;
    });
    const parsed = parse(
      ORDER.replace('"orderNumber":"PO-1"', '"orderNumber":"PO-1","x":"y"'),
      warn,
    );
    expect(parsed.issues.map((i) => i.severity)).toEqual(['warning']);
  });

  it('AC5 REQ-GRM-006 non-canonical input is semantically equal after a round trip', () => {
    const messy =
      '\uFEFF{ "lines": [ { "quantity": 4, "item": "WIDGET-9", "lineNumber": 1 } ],\r\n' +
      '  "header": { "buyer": { "name": "N", "id": "B" }, "orderDate": "2026-12-21", "orderNumber": "PO-1" } }';
    const first = parse(messy);
    expect(first.issues).toEqual([]);
    const written = serializeDocument(first.tree, acmeGrammar(), { registry });
    expect(dec.decode(written.bytes)).toBe(
      '{"header":{"orderNumber":"PO-1","orderDate":"2026-12-21","buyer":{"id":"B","name":"N"}},' +
        '"lines":[{"lineNumber":1,"item":"WIDGET-9","quantity":4}]}',
    );
    expect(treeEquals(parse(written.bytes).tree, first.tree)).toBe(true);
  });

  it('AC5 REQ-GRM-006 canonical input is byte-equal after a round trip', () => {
    const written = serializeDocument(parse(ORDER).tree, acmeGrammar(), { registry });
    expect(dec.decode(written.bytes)).toBe(ORDER);
  });

  it('REQ-GRM-009 drops a UTF-8 BOM and keeps offsets relative to the input', () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(ORDER)]);
    const parsed = parse(withBom);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
    const bad = parse(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('{"header":}')]));
    expect(bad.issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', offset: 13 });
  });

  it('REQ-GRM-009 invalid UTF-8 is a PARSE_SYNTAX error', () => {
    const input = new Uint8Array([...bytes('{"header":{"orderNumber":"'), 0xff, ...bytes('"}}')]);
    expect(parse(input).issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', offset: 26 });
  });

  it('WP-106 writes N and R fields as JSON numbers and flags text that is not one', () => {
    const tree = structuredClone(ORDER_TREE);
    const line = tree.c?.[1]?.c?.[0] as Node;
    line.f.quantity = '4,5';
    line.f.lineNumber = ['1', '2'];
    const written = serializeDocument(tree, acmeGrammar(), { registry });
    expect(dec.decode(written.bytes)).toContain(
      '"lineNumber":[1,2],"item":"WIDGET-9","quantity":"4,5"',
    );
    expect(written.issues).toEqual([
      expect.objectContaining({
        code: 'FIELD_INVALID',
        nodePath: 'lines[1]/line[1]',
        field: 'quantity',
      }),
    ]);
  });

  it('WP-106 pretty output indents by two spaces and parses to the same tree', () => {
    const pretty = createJsonCodec({ pretty: true });
    const out = dec.decode(pretty.write(ORDER_TREE, acmeGrammar()).bytes);
    expect(out.startsWith('{\n  "header": {\n    "orderNumber": "PO-1",')).toBe(true);
    expect(parse(out).tree).toEqual(ORDER_TREE);
    const four = dec.decode(createJsonCodec({ pretty: 4 }).write(ORDER_TREE, acmeGrammar()).bytes);
    expect(four.startsWith('{\n    "header"')).toBe(true);
  });

  it('WP-106 the codec is in the default registry for editype json', () => {
    expect(createCodecRegistry().get('json')).toBe(jsonCodec);
  });

  it('WP-106 value shapes that do not fit the grammar are reported and dropped', () => {
    const parsed = parse(
      '{"header":{"orderNumber":{"a":1},"orderDate":null,"buyer":"B","fax":["x",["y"]]},' +
        '"lines":["not an object",{"lineNumber":1,"item":"I","quantity":1}]}',
    );
    const messages = parsed.issues.map((i) => `${i.code} ${i.nodePath ?? ''} ${i.field ?? ''}`);
    expect(messages).toEqual([
      'PARSE_STRUCTURE header[1] orderNumber',
      'PARSE_STRUCTURE header[1] buyer',
      'PARSE_STRUCTURE header[1] fax',
      'PARSE_STRUCTURE lines[1] ',
    ]);
    expect(parsed.tree.c?.[0]?.f).toEqual({ fax: ['x'] });
  });

  it('WP-106 composite sub-fields: unknown ones are reported, null ones skipped', () => {
    const parsed = parse(
      ORDER.replace('"name":"ACME Buyer"', '"name":null,"zip":"1","__proto__":"p","deep":{}'),
    );
    expect(parsed.issues.map((i) => i.field)).toEqual([
      'buyer.zip',
      'buyer.__proto__',
      'buyer.deep',
      'buyer.deep',
    ]);
    expect(parsed.tree.c?.[0]?.f.buyer).toEqual({ id: 'B-7', zip: '1' });
    const out = dec.decode(serializeDocument(parsed.tree, acmeGrammar(), { registry }).bytes);
    expect(out).toContain('"buyer":{"id":"B-7","zip":"1"}');
  });

  it('WP-106 unknown values keep what fits a field and drop the rest', () => {
    const parsed = parse(
      ORDER.replace(
        '"orderNumber":"PO-1"',
        '"orderNumber":"PO-1","list":[1,null,"a"],"flat":{"k":true,"n":null},"deep":[{}],"__proto__":"x"',
      ).replace(
        '{"header"',
        '{"many":[{"a":[1]},{"b":{"c":"d"},"__proto__":"e","x":[[1]]}],"header"',
      ),
    );
    const header = parsed.tree.c?.find((n) => n.rec === 'header') as Node;
    expect(header.f.list).toEqual(['1', '', 'a']);
    expect(header.f.flat).toEqual({ k: 'true' });
    expect(Object.hasOwn(header.f, 'deep')).toBe(false);
    expect(Object.hasOwn(header.f, '__proto__')).toBe(false);
    // Unknown root objects stay in the root.
    expect(parsed.tree.c?.map((n) => n.rec)).toEqual(['many', 'many', 'header', 'lines', 'lines']);
    const many = parsed.tree.c?.filter((n) => n.rec === 'many');
    expect(many).toEqual([
      { rec: 'many', f: { a: ['1'] } },
      { rec: 'many', f: { b: { c: 'd' } } },
    ]);
    const out = dec.decode(serializeDocument(parsed.tree, acmeGrammar(), { registry }).bytes);
    expect(out).toContain('"many":[{"a":["1"]},{"b":{"c":"d"}}]');
    expect(out).toContain('"list":["1","","a"],"flat":{"k":"true"}');
  });

  it('WP-106 a non-object root is a PARSE_STRUCTURE error', () => {
    const parsed = parse('[1]');
    expect(parsed.issues[0]).toMatchObject({ code: 'PARSE_STRUCTURE', offset: 0, segment: 1 });
  });

  it('WP-106 writes unknown nodes and extra group children generically', () => {
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        { rec: 'header', f: { orderNumber: 'PO-1', unknown: { a: 'b' } } },
        {
          rec: 'lines',
          f: {},
          c: [
            { rec: 'line', f: { lineNumber: '1' } },
            { rec: 'line', f: { lineNumber: '2' } },
            {
              rec: 'note',
              f: { t: 'x' },
              c: [
                { rec: 'sub', f: {} },
                { rec: 'sub', f: {} },
              ],
            },
          ],
        },
        { rec: 'odd', f: {}, c: [{ rec: 'inner', f: { v: '1' } }] },
        { rec: 'odd', f: {} },
      ],
    };
    const out = dec.decode(serializeDocument(tree, acmeGrammar(), { registry }).bytes);
    expect(out).toBe(
      '{"header":{"orderNumber":"PO-1","unknown":{"a":"b"}},' +
        '"lines":[{"lineNumber":1,"line":{"lineNumber":2},"note":{"t":"x","sub":[{},{}]}}],' +
        '"odd":[{"inner":{"v":"1"}},{}]}',
    );
  });

  it('WP-106 nested groups: a group whose first child is a group merges both heads', () => {
    const grammar = acmeGrammar((doc) => {
      doc.structure = [
        { record: 'header', min: 1, max: 1 },
        {
          group: 'outer',
          max: 9,
          children: [
            { group: 'lines', max: 1, children: [{ record: 'line', min: 1, max: 1 }] },
            { record: 'header', max: 1 },
          ],
        },
      ];
      return doc;
    });
    const input =
      '{"header":{"orderNumber":"PO-1"},"outer":[{"lineNumber":1,"header":{"orderNumber":"X"}}]}';
    const parsed = parse(input, grammar);
    expect(
      parsed.issues.filter((i) => i.code !== 'PARSE_STRUCTURE' || i.field === undefined),
    ).toEqual(parsed.issues.filter((i) => i.message.startsWith('Mandatory')));
    expect(parsed.tree.c?.[1]).toEqual({
      rec: 'outer',
      f: {},
      c: [
        { rec: 'lines', f: {}, c: [{ rec: 'line', f: { lineNumber: '1' } }] },
        { rec: 'header', f: { orderNumber: 'X' } },
      ],
    });
    expect(dec.decode(serializeDocument(parsed.tree, grammar, { registry }).bytes)).toBe(input);
  });

  it('WP-106 a group that is not an object is reported with its node path', () => {
    const grammar = acmeGrammar((doc) => {
      doc.structure = [
        {
          group: 'g',
          max: 1,
          children: [{ group: 'lines', max: 1, children: [{ record: 'line' }] }],
        },
      ];
      return doc;
    });
    const parsed = parse('{"g":1}', grammar);
    expect(parsed.issues[0]).toMatchObject({
      code: 'PARSE_STRUCTURE',
      nodePath: 'g[1]',
      recordId: 'g',
    });
  });

  it('WP-106 a grammar without structure or records still reads and writes', () => {
    const codec = createJsonCodec();
    const grammar = { checksum: '0'.repeat(64), grammar: { ...acmeGrammar().grammar } };
    delete grammar.grammar.structure;
    delete grammar.grammar.records;
    grammar.grammar.syntax = {};
    const result = codec.tokenize(bytes('{"a":{"b":"c"}}'), grammar);
    expect(result.records).toEqual([{ id: 'a', fields: { b: 'c' }, segment: 1, offset: 5 }]);
    expect(
      dec.decode(codec.write({ rec: 'x', f: {}, c: [{ rec: 'a', f: { b: 'c' } }] }, grammar).bytes),
    ).toBe('{"a":{"b":"c"}}');
  });
});

describe('JSON reader (WP-106)', () => {
  const syntaxIssue = (text: string | Uint8Array) =>
    parseJsonSchemaless(typeof text === 'string' ? bytes(text) : text).issues[0];

  it.each([
    ['', 0, 'unexpected end of input'],
    ['   ', 3, 'unexpected end of input'],
    ['{"a":1} x', 8, 'unexpected content'],
    ['{"a" 1}', 5, "expected ':'"],
    ['{"a":1 "b":2}', 7, "expected ',' or '}'"],
    ['[1 2]', 3, "expected ',' or ']'"],
    ['{a:1}', 1, 'expected a member name'],
    ['tru', 0, 'invalid literal'],
    ['nul', 0, 'invalid literal'],
    ['falsy', 0, 'invalid literal'],
    ['01', 0, 'invalid number'],
    ['-', 0, 'invalid number'],
    ['1.', 0, 'invalid number'],
    ['1e', 0, 'invalid number'],
    ['+1', 0, 'unexpected character'],
    ['"abc', 0, 'unterminated string'],
    ['"a\tb"', 2, 'control character'],
    ['"\\x"', 1, 'invalid escape'],
    ['"\\', 1, 'invalid escape'],
    ['"\\u12G4"', 1, 'invalid \\u escape'],
    ['"\\u12', 1, 'invalid \\u escape'],
  ])('AC4 REQ-GRM-004 %j is PARSE_SYNTAX at byte %i', (text, offset, reason) => {
    const issue = syntaxIssue(text);
    expect(issue).toMatchObject({ code: 'PARSE_SYNTAX', severity: 'error', offset, segment: 1 });
    expect(issue?.message).toContain(reason);
  });

  it('AC4 REQ-GRM-004 counts lines across LF and CRLF', () => {
    expect(syntaxIssue('{\r\n"a":\n\n  x}')).toMatchObject({ segment: 4, offset: 11 });
  });

  it('REQ-GRM-004 SPEC-Q-122 rejects nesting deeper than MAX_TREE_DEPTH tree levels', () => {
    // The root container is tree level 0, so MAX_JSON_DEPTH levels below it means
    // MAX_JSON_DEPTH + 1 nested containers.
    expect(MAX_JSON_DEPTH).toBe(MAX_TREE_DEPTH);
    const levels = MAX_JSON_DEPTH + 1;
    const deep = `${'['.repeat(levels + 1)}${']'.repeat(levels + 1)}`;
    expect(syntaxIssue(deep)).toMatchObject({ code: 'PARSE_SYNTAX', segment: 1, offset: levels });
    expect(syntaxIssue(deep)?.message).toContain('nesting too deep');
    const deepObj = `${'{"a":'.repeat(levels + 1)}1${'}'.repeat(levels + 1)}`;
    expect(syntaxIssue(deepObj)?.message).toContain('nesting too deep');
    const ok = `${'['.repeat(levels)}${']'.repeat(levels)}`;
    expect(parseJsonSchemaless(bytes(ok)).issues).toEqual([]);
  });

  it('WP-106 decodes escapes, surrogate pairs and lone surrogates', () => {
    const text = '{"s":"a\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9\\uD83D\\uDE00\\uD800 é😀"}';
    const { tree, issues } = parseJsonSchemaless(bytes(text));
    expect(issues).toEqual([]);
    expect(tree.f.s).toBe('a"\\/\b\f\n\r\té😀\uD800 é😀');
    expect(JSON.parse(dec.decode(writeJsonSchemaless(tree).bytes))).toEqual(JSON.parse(text));
  });

  it('WP-106 a repeated member name keeps the last value and is flagged', () => {
    const { tree, issues } = parseJsonSchemaless(bytes('{"a":1,\n"a":{"b":"c"}}'));
    expect(issues).toEqual([
      expect.objectContaining({ code: 'PARSE_SYNTAX', severity: 'error', segment: 2, offset: 8 }),
    ]);
    expect(tree).toEqual({ rec: 'json', f: {}, c: [{ rec: 'a', f: { b: 'c' } }] });
  });
});

describe('JSON codec, schemaless (WP-106)', () => {
  const roundTrip = (value: unknown): unknown => {
    const { tree, issues } = parseJsonSchemaless(bytes(JSON.stringify(value)));
    expect(issues).toEqual([]);
    return JSON.parse(dec.decode(writeJsonSchemaless(tree).bytes));
  };

  it('AC2 section-18 Q-029 builds the tree from the JSON shape alone', () => {
    const input = {
      id: 'A-1',
      count: 3,
      ok: true,
      none: null,
      tags: ['x', 'y'],
      mixed: [1, 'two'],
      customer: { name: 'C', address: { city: 'Z' } },
      items: [{ sku: 'S1' }, { sku: 'S2' }],
      one: [{ sku: 'S3' }],
      grid: [[1, 2], ['a'], { k: 'v' }, 'loose'],
      '#hash': 'h',
      empty: [],
      obj: {},
    };
    const { tree } = parseJsonSchemaless(bytes(JSON.stringify(input)));
    expect(tree).toEqual({
      rec: 'json',
      f: {
        id: 'A-1',
        count: '3',
        ok: 'true',
        none: '',
        tags: ['x', 'y'],
        mixed: ['1', 'two'],
        '##hash': 'h',
        empty: [],
        [JSON_TYPES_FIELD]: {
          count: 'number',
          ok: 'boolean',
          none: 'null',
          mixed: '[ns]',
          items: 'array',
          one: 'array',
          grid: 'array',
        },
      },
      c: [
        { rec: 'customer', f: { name: 'C' }, c: [{ rec: 'address', f: { city: 'Z' } }] },
        { rec: 'items', f: { sku: 'S1' } },
        { rec: 'items', f: { sku: 'S2' } },
        { rec: 'one', f: { sku: 'S3' } },
        {
          rec: 'grid',
          f: { [JSON_ITEM]: ['1', '2'], [JSON_TYPES_FIELD]: { [JSON_ITEM]: '[nn]' } },
        },
        { rec: 'grid', f: { [JSON_ITEM]: ['a'] } },
        { rec: 'grid', f: { k: 'v' } },
        { rec: 'grid', f: { [JSON_ITEM]: 'loose' } },
        { rec: 'obj', f: {} },
      ],
    });
    expect(roundTrip(input)).toEqual(input);
  });

  it('AC2 Q-029 a top-level array becomes repeated children of the root', () => {
    const { tree } = parseJsonSchemaless(bytes('[{"a":"1"},{"a":"2"}]'), { root: 'rows' });
    expect(tree).toEqual({
      rec: 'rows',
      f: { [JSON_TYPES_FIELD]: { [JSON_ITEM]: 'array' } },
      c: [
        { rec: JSON_ITEM, f: { a: '1' } },
        { rec: JSON_ITEM, f: { a: '2' } },
      ],
    });
    expect(dec.decode(writeJsonSchemaless(tree).bytes)).toBe('[{"a":"1"},{"a":"2"}]');
    expect(roundTrip([[[]], 'x', 5])).toEqual([[[]], 'x', 5]);
    expect(roundTrip('scalar')).toBe('scalar');
    expect(roundTrip(null)).toBe(null);
  });

  it('AC2 fast-check: any JSON value round-trips to a deep-equal value', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(roundTrip(value)).toEqual(JSON.parse(JSON.stringify(value)));
      }),
      { numRuns: 300 },
    );
  });

  it('AC2 member names that clash with reserved names survive', () => {
    const input = { '#types': 'a', '#item': ['b'], '##x': 1, __proto__: { y: 'z' } };
    const parsed = JSON.parse('{"#types":"a","#item":["b"],"##x":1,"__proto__":{"y":"z"}}');
    expect(roundTrip(parsed)).toEqual(parsed);
    void input;
  });

  it('AC3 REQ-CON-005 a long number keeps every digit in schemaless mode', () => {
    const text = '{"n":12345678901234567890.123456789,"l":[1e400,-0.0]}';
    const { tree } = parseJsonSchemaless(bytes(text));
    expect(tree.f.n).toBe('12345678901234567890.123456789');
    expect(dec.decode(writeJsonSchemaless(tree).bytes)).toBe(text);
  });

  it('AC5 REQ-GRM-006 canonical schemaless input is byte-equal; pretty output is indented', () => {
    const text = '{"a":"1","b":[1,true,null],"c":{"d":[]},"e":[{"f":"g"}]}';
    const { tree } = parseJsonSchemaless(bytes(text));
    expect(dec.decode(writeJsonSchemaless(tree).bytes)).toBe(text);
    expect(dec.decode(writeJsonSchemaless(tree, { pretty: true }).bytes)).toBe(
      '{\n  "a": "1",\n  "b": [\n    1,\n    true,\n    null\n  ],\n  "c": {\n    "d": []\n  },\n' +
        '  "e": [\n    {\n      "f": "g"\n    }\n  ]\n}',
    );
  });

  it('REQ-GRM-004 SPEC-Q-122 schemaless nesting is bound by MAX_TREE_DEPTH at the codec', () => {
    const nested = (levels: number) =>
      bytes(`${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}`);
    // MAX_TREE_DEPTH object members below the root: the deepest tree the contract accepts.
    const atLimit = parseJsonSchemaless(nested(MAX_TREE_DEPTH + 1));
    expect(atLimit.issues).toEqual([]);
    expect(() => parseTree(atLimit.tree)).not.toThrow();
    const over = parseJsonSchemaless(bytes(`\n${'{"a":'.repeat(400)}1${'}'.repeat(400)}`));
    expect(over.tree).toEqual({ rec: 'json', f: {} });
    expect(over.issues).toEqual([
      expect.objectContaining({ code: 'PARSE_SYNTAX', severity: 'error', segment: 2 }),
    ]);
    expect(over.issues[0]?.offset).toBe(1 + 5 * (MAX_TREE_DEPTH + 1));
    // Arrays of arrays add wrapper nodes, still within the tree contract's depth.
    const arrays = parseJsonSchemaless(
      bytes(`${'['.repeat(MAX_TREE_DEPTH + 1)}${']'.repeat(MAX_TREE_DEPTH + 1)}`),
    );
    expect(arrays.issues).toEqual([]);
    expect(() => parseTree(arrays.tree)).not.toThrow();
  });

  it('REQ-GRM-004 SPEC-Q-122 schemaless trees are bound by MAX_TREE_NODES at the codec', () => {
    const elements = (count: number) => bytes(`[\n${new Array(count).fill('{}').join(',')}]`);
    // The root wrapper plus MAX_TREE_NODES - 1 children: exactly the cap.
    const atCap = parseJsonSchemaless(elements(MAX_TREE_NODES - 1));
    expect(atCap.issues).toEqual([]);
    expect(atCap.tree.c).toHaveLength(MAX_TREE_NODES - 1);
    const over = parseJsonSchemaless(elements(MAX_TREE_NODES));
    expect(over.tree).toEqual({ rec: 'json', f: {} });
    expect(over.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        segment: 2,
        offset: 2 + 3 * (MAX_TREE_NODES - 1),
      }),
    ]);
    expect(over.issues[0]?.message).toContain(`${MAX_TREE_NODES}`);
  }, 30_000);

  it('WP-106 invalid JSON gives an empty root and the syntax issue', () => {
    expect(parseJsonSchemaless(bytes('{'))).toMatchObject({
      tree: { rec: 'json', f: {} },
      issues: [{ code: 'PARSE_SYNTAX' }],
    });
  });

  it('WP-106 trees built by mappings write with strings as the default type', () => {
    const tree: Node = {
      rec: 'json',
      f: {
        a: '1',
        n: 'not a number',
        b: 'maybe',
        comp: { x: 'y' },
        [JSON_TYPES_FIELD]: { n: 'number', b: 'boolean', a: 'number' },
      },
      c: [{ rec: 'k', f: {} }],
    };
    expect(dec.decode(writeJsonSchemaless(tree).bytes)).toBe(
      '{"a":1,"n":"not a number","b":"maybe","comp":{"x":"y"},"k":{}}',
    );
    const odd: Node = { rec: 'json', f: { [JSON_TYPES_FIELD]: ['bad'] } };
    expect(dec.decode(writeJsonSchemaless(odd).bytes)).toBe('{}');
  });
});
