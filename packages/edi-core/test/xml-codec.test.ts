import * as fc from 'fast-check';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  createCodecRegistry,
  createXmlCodec,
  escapeAttribute,
  escapeText,
  MAX_XML_DEPTH,
  MAX_XML_ELEMENTS,
  MAX_XML_ISSUES,
  type Node,
  parseDocument,
  serializeDocument,
  tokenizeXml,
  treeEquals,
  XmlTokenizer,
  xmlCodec,
} from '../src/index.ts';
import { xmlDoc, xmlGrammar } from './xml-grammar.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (text: string): Uint8Array => enc.encode(text);
const registry = new CodecRegistry().register(xmlCodec);
const prettyRegistry = new CodecRegistry().register(createXmlCodec({ pretty: true }));
const NS = 'urn:example:acme:order:v1';

/** The `index`th child of `node`; fails the test when it is missing. */
function childAt(node: Node, index: number): Node {
  const child = node.c?.[index];
  if (child === undefined) throw new Error(`no child ${index} under ${node.rec}`);
  return child;
}

const ORDER =
  `<?xml version="1.0" encoding="UTF-8"?><acme:Order xmlns:acme="${NS}">` +
  '<acme:Header id="PO-1"><acme:Date>2026-12-21</acme:Date>' +
  '<acme:Buyer gln="5412345000013"><acme:Name>ACME Buyer</acme:Name></acme:Buyer></acme:Header>' +
  '<acme:Line number="1"><acme:Item>WIDGET-9</acme:Item><acme:Quantity>4</acme:Quantity></acme:Line>' +
  '<acme:Line number="2"><acme:Item>GADGET-3</acme:Item><acme:Quantity>12.5</acme:Quantity></acme:Line>' +
  '</acme:Order>';

const ORDER_TREE: Node = {
  rec: 'acme_order_v1',
  f: {},
  c: [
    {
      rec: 'acme:Header',
      f: {
        '@id': 'PO-1',
        'acme:Date': '2026-12-21',
        'acme:Buyer': { '@gln': '5412345000013', 'acme:Name': 'ACME Buyer' },
      },
    },
    {
      rec: 'Lines',
      f: {},
      c: [
        {
          rec: 'acme:Line',
          f: { '@number': '1', 'acme:Item': 'WIDGET-9', 'acme:Quantity': '4' },
        },
      ],
    },
    {
      rec: 'Lines',
      f: {},
      c: [
        {
          rec: 'acme:Line',
          f: { '@number': '2', 'acme:Item': 'GADGET-3', 'acme:Quantity': '12.5' },
        },
      ],
    },
  ],
};

function parse(input: string | Uint8Array, grammar = xmlGrammar()) {
  return parseDocument(typeof input === 'string' ? bytes(input) : input, grammar, { registry });
}

function write(tree: Node, grammar = xmlGrammar(), pretty = false) {
  return serializeDocument(tree, grammar, { registry: pretty ? prettyRegistry : registry });
}

describe('XML codec (WP-107)', () => {
  it('registers the xml codec in createCodecRegistry', () => {
    expect(createCodecRegistry().get('xml').editype).toBe('xml');
  });

  it('AC1 section-9 Q-029 parses records with the grammar prefix:local names', () => {
    const parsed = parse(ORDER);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('AC1 Q-029 another prefix and a default namespace for the same URI give the same tree', () => {
    const other = ORDER.replace(/(<\/?)acme:/g, '$1x:').replace('xmlns:acme', 'xmlns:x');
    const byDefault = ORDER.replace(/(<\/?)acme:/g, '$1').replace(
      `xmlns:acme="${NS}"`,
      `xmlns="${NS}"`,
    );
    expect(other).toContain('<x:Header');
    expect(byDefault).toContain('<Header');
    for (const input of [other, byDefault]) {
      const parsed = parse(input);
      expect(parsed.issues).toEqual([]);
      expect(parsed.tree).toEqual(ORDER_TREE);
    }
  });

  it('AC1 Q-029 output uses the grammar prefixes, declared on the root', () => {
    const byDefault = ORDER.replace(/(<\/?)acme:/g, '$1').replace(
      `xmlns:acme="${NS}"`,
      `xmlns="${NS}"`,
    );
    const written = write(parse(byDefault).tree);
    expect(written.issues).toEqual([]);
    expect(dec.decode(written.bytes)).toBe(ORDER);
  });

  it('AC1 Q-166 a grammar default namespace ("" prefix) maps the URI to bare names', () => {
    const grammar = xmlGrammar((doc) => {
      const rename = (id: string): string => id.replace(/^acme:/, '');
      const json = JSON.stringify(doc).replaceAll('acme:', '');
      const out = JSON.parse(json) as typeof doc;
      out.syntax = { ...out.syntax, root: rename('acme:Order'), namespaces: { '': NS } };
      return out;
    });
    const parsed = parse(ORDER, grammar);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree.c?.[0]?.rec).toBe('Header');
    const text = dec.decode(write(parsed.tree, grammar).bytes);
    expect(text).toContain(`<Order xmlns="${NS}"><Header id="PO-1">`);
    expect(treeEquals(parse(text, grammar).tree, parsed.tree)).toBe(true);
  });

  it('AC1 Q-166 an element in a namespace the grammar does not declare is reported', () => {
    const input = ORDER.replace(
      '<acme:Line number="1">',
      '<acme:Line number="1" xmlns:o="urn:other"><o:Extra>1</o:Extra>',
    );
    const parsed = parse(input);
    const messages = parsed.issues.map((i) => i.message);
    expect(messages).toContain(
      "Namespace of o:Extra is not declared in the grammar; the document's prefix is kept",
    );
    expect(parsed.tree.c?.[1]?.c?.[0]?.f['o:Extra']).toBe('1');
    // The prefix is not the grammar's, so the writer cannot declare it.
    const written = write(parsed.tree);
    expect(written.issues.map((i) => i.message)).toContain(
      'o:Extra is not a valid XML element name for this grammar; not written',
    );
  });

  it('AC1 a URI listed under two grammar prefixes resolves to the first; xml: is always bound', () => {
    const grammar = xmlGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, namespaces: { acme: NS, alt: NS } },
    }));
    const input = ORDER.replace('<acme:Header id="PO-1">', '<acme:Header id="PO-1" xml:lang="en">');
    const parsed = parse(input, grammar);
    expect(parsed.issues.map((i) => i.message)).toEqual([
      'Field @xml:lang is not defined in the grammar',
    ]);
    expect(childAt(parsed.tree, 0).f['@xml:lang']).toBe('en');
    const text = dec.decode(write(parsed.tree, grammar).bytes);
    expect(text).toContain(`<acme:Order xmlns:acme="${NS}" xmlns:alt="${NS}">`);
    expect(text).toContain('<acme:Header id="PO-1" xml:lang="en">');
  });

  it('AC2 section-9 attributes are @name fields on read and attributes on write', () => {
    const parsed = parse(ORDER);
    const header = parsed.tree.c?.[0] as Node;
    expect(header.f['@id']).toBe('PO-1');
    expect(header.f['acme:Buyer']).toEqual({ '@gln': '5412345000013', 'acme:Name': 'ACME Buyer' });
    const text = dec.decode(write(parsed.tree).bytes);
    expect(text).toContain('<acme:Header id="PO-1">');
    expect(text).toContain('<acme:Buyer gln="5412345000013">');
    expect(text).not.toContain('<id>');
    expect(text).not.toContain('@');
  });

  it('AC2 attribute fields come first, then elements in grammar order, then unknown fields', () => {
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        {
          rec: 'acme:Header',
          f: { 'acme:Extra': 'x', 'acme:Date': '2026-12-21', '@id': 'PO-1' },
        },
      ],
    };
    const text = dec.decode(write(tree).bytes);
    expect(text).toContain(
      '<acme:Header id="PO-1"><acme:Date>2026-12-21</acme:Date><acme:Extra>x</acme:Extra></acme:Header>',
    );
  });

  it('AC3 section-18 pretty and compact output are valid XML and parse into equal trees', () => {
    const tree = parse(ORDER).tree;
    const compact = write(tree);
    const pretty = write(tree, xmlGrammar(), true);
    const prettyText = dec.decode(pretty.bytes);
    expect(prettyText).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<acme:Order xmlns:acme="${NS}">`,
        '  <acme:Header id="PO-1">',
        '    <acme:Date>2026-12-21</acme:Date>',
        '    <acme:Buyer gln="5412345000013">',
        '      <acme:Name>ACME Buyer</acme:Name>',
        '    </acme:Buyer>',
        '  </acme:Header>',
        '  <acme:Line number="1">',
        '    <acme:Item>WIDGET-9</acme:Item>',
        '    <acme:Quantity>4</acme:Quantity>',
        '  </acme:Line>',
        '  <acme:Line number="2">',
        '    <acme:Item>GADGET-3</acme:Item>',
        '    <acme:Quantity>12.5</acme:Quantity>',
        '  </acme:Line>',
        '</acme:Order>',
        '',
      ].join('\n'),
    );
    expect(dec.decode(compact.bytes)).not.toMatch(/>\s+</);
    const fromCompact = parse(compact.bytes);
    const fromPretty = parse(pretty.bytes);
    expect(fromCompact.issues).toEqual([]);
    expect(fromPretty.issues).toEqual([]);
    expect(treeEquals(fromCompact.tree, fromPretty.tree)).toBe(true);
    expect(treeEquals(fromPretty.tree, tree)).toBe(true);
  });

  it('AC4 REQ-GRM-009 an ISO-8859-1 prolog decodes correctly', () => {
    const text = ORDER.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"').replace(
      'ACME Buyer',
      'Müller Café',
    );
    const latin1 = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
    const parsed = parse(latin1);
    expect(parsed.issues).toEqual([]);
    const header = parsed.tree.c?.[0] as Node;
    expect(header.f['acme:Buyer']).toEqual({ '@gln': '5412345000013', 'acme:Name': 'Müller Café' });
  });

  it('AC4 REQ-GRM-009 a UTF-8 BOM is accepted and byte offsets count it', () => {
    const input = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(ORDER)]);
    const parsed = parse(input);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
    const tokens = [...tokenizeXml(input, xmlDoc).records];
    expect(tokens[0]?.offset).toBe(3 + ORDER.indexOf('<acme:Header'));
  });

  it('AC4 REQ-GRM-009 UTF-16 with a BOM decodes, with byte offsets of two bytes a unit', () => {
    const text = ORDER.replace('encoding="UTF-8"', 'encoding="UTF-16"');
    const body = new Uint8Array(2 + text.length * 2);
    body.set([0xff, 0xfe]);
    for (let i = 0; i < text.length; i++) body[2 + i * 2] = text.charCodeAt(i);
    const tokenizer = tokenizeXml(body, xmlDoc);
    expect(tokenizer.issues).toEqual([]);
    expect(tokenizer.records[0]?.offset).toBe(2 + 2 * text.indexOf('<acme:Header'));
  });

  it('AC4 REQ-GRM-009 output uses the grammar charset, named in the prolog', () => {
    const grammar = xmlGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset: 'UNOC' } }));
    const tree = structuredClone(ORDER_TREE);
    childAt(tree, 0).f['acme:Date'] = 'Café';
    const written = write(tree, grammar);
    expect(written.issues).toEqual([]);
    const prolog = '<?xml version="1.0" encoding="ISO-8859-1"?>';
    const head = Array.from(written.bytes.subarray(0, prolog.length), (b) =>
      String.fromCharCode(b),
    ).join('');
    expect(head).toBe(prolog);
    expect(Array.from(written.bytes)).toContain(0xe9);
    expect(treeEquals(parse(written.bytes, grammar).tree, tree)).toBe(true);
  });

  it('REQ-GRM-009 characters outside the output charset are FIELD_INVALID and referenced', () => {
    const grammar = xmlGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, charset: 'ISO-8859-1' },
    }));
    const tree = structuredClone(ORDER_TREE);
    childAt(tree, 0).f['acme:Date'] = 'a€b';
    const written = write(tree, grammar);
    expect(written.issues).toEqual([
      expect.objectContaining({
        code: 'FIELD_INVALID',
        severity: 'error',
        recordId: 'acme:Header',
        nodePath: 'acme:Header[1]',
        field: 'acme:Date',
      }),
    ]);
    const text = Array.from(written.bytes, (b) => String.fromCharCode(b)).join('');
    expect(text).toContain('<acme:Date>a&#x20AC;b</acme:Date>');
    expect(childAt(parse(written.bytes, grammar).tree, 0).f['acme:Date']).toBe('a€b');
  });

  it('REQ-GRM-009 characters XML cannot carry are FIELD_INVALID and left out', () => {
    const tree = structuredClone(ORDER_TREE);
    childAt(tree, 0).f['acme:Date'] = 'a\u0001b';
    const written = write(tree);
    expect(written.issues.map((i) => i.code)).toEqual(['FIELD_INVALID']);
    expect(dec.decode(written.bytes)).toContain('<acme:Date>ab</acme:Date>');
  });

  it('AC4 an unsupported declared encoding is PARSE_SYNTAX', () => {
    const parsed = parse(ORDER.replace('encoding="UTF-8"', 'encoding="X-NOPE"'));
    expect(parsed.issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', offset: 0, segment: 1 });
  });

  it('AC4 invalid UTF-8 bytes are PARSE_SYNTAX', () => {
    const input = bytes(ORDER);
    const at = ORDER.indexOf('WIDGET');
    input[at] = 0xff;
    const parsed = parse(input);
    expect(parsed.issues[0]).toMatchObject({ code: 'PARSE_SYNTAX', severity: 'error' });
    expect(parsed.tree.c).toEqual([]);
  });

  it('AC4 a byte the declared charset does not define is PARSE_SYNTAX', () => {
    const text = ORDER.replace('encoding="UTF-8"', 'encoding="ASCII"');
    const input = bytes(text);
    input[text.indexOf('WIDGET')] = 0xe9;
    const parsed = parse(input);
    expect(parsed.issues[0]?.code).toBe('PARSE_SYNTAX');
    expect(parsed.issues[0]?.message).toContain('not defined in ASCII');
  });

  it('AC5 REQ-GRM-004 malformed XML is PARSE_SYNTAX with line and byte offset', () => {
    const input = `<?xml version="1.0"?>\n<acme:Order xmlns:acme="${NS}">\n<acme:Header id="PO-1">\n</acme:Line></acme:Order>`;
    const parsed = parse(input);
    expect(parsed.issues[0]).toEqual({
      code: 'PARSE_SYNTAX',
      severity: 'error',
      message: `Invalid XML at line 4, byte ${input.indexOf('</acme:Line>') + 12}: unexpected close tag.`,
      segment: 4,
      offset: input.indexOf('</acme:Line>') + 12,
    });
    expect(parsed.tree.c).toEqual([]);
  });

  it('AC5 REQ-GRM-004 a wrong root element is PARSE_STRUCTURE with line and byte offset', () => {
    const input = `<?xml version="1.0"?>\n\n<acme:Invoice xmlns:acme="${NS}"><acme:Header id="1"><acme:Date>d</acme:Date></acme:Header><acme:Line number="1"><acme:Item>i</acme:Item><acme:Quantity>1</acme:Quantity></acme:Line></acme:Invoice>`;
    const parsed = parse(input);
    expect(parsed.issues).toEqual([
      {
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        message: 'The root element is acme:Invoice, expected acme:Order',
        segment: 3,
        offset: input.indexOf('<acme:Invoice'),
      },
    ]);
  });

  it('AC5 REQ-GRM-004 offsets are byte offsets after multi-byte characters', () => {
    const input = ORDER.replace('ACME Buyer', 'Ωmega €');
    const tokens = tokenizeXml(bytes(input), xmlDoc).records;
    const line = input.indexOf('<acme:Line');
    const extra = bytes('Ωmega €').length - 'Ωmega €'.length;
    expect(tokens[1]?.offset).toBe(line + extra);
    expect(tokens[1]?.segment).toBe(1);
  });

  it('AC5 line numbers count LF, CR LF and lone CR line ends', () => {
    const input = `<acme:Order xmlns:acme="${NS}">\r\n<acme:Header id="1"/>\r<acme:Line number="1"/>\n<acme:Line number="2"/></acme:Order>`;
    const tokens = tokenizeXml(bytes(input), xmlDoc).records;
    expect(tokens.map((t) => t.segment)).toEqual([2, 3, 4]);
  });

  it('AC5 an unclosed document and an undefined entity are PARSE_SYNTAX', () => {
    expect(parse(`<acme:Order xmlns:acme="${NS}">`).issues[0]?.message).toContain(
      'unclosed tag: acme:Order',
    );
    expect(parse(`<acme:Order xmlns:acme="${NS}">&nope;</acme:Order>`).issues[0]?.code).toBe(
      'PARSE_SYNTAX',
    );
  });

  it('untrusted input: a DTD is rejected, so no entity is expanded', () => {
    const input = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><acme:Order xmlns:acme="${NS}">&x;</acme:Order>`;
    const parsed = parse(input);
    expect(parsed.issues[0]).toMatchObject({
      code: 'PARSE_SYNTAX',
      message: expect.stringContaining('a document type declaration (DTD) is not accepted'),
    });
    expect(parsed.tree.c).toEqual([]);
  });

  it('untrusted input: nesting deeper than the tree contract allows is PARSE_SYNTAX', () => {
    const depth = MAX_XML_DEPTH + 1;
    const input = `<acme:Order xmlns:acme="${NS}">${'<a>'.repeat(depth)}${'</a>'.repeat(depth)}</acme:Order>`;
    const parsed = parse(input);
    expect(parsed.issues.find((i) => i.code === 'PARSE_SYNTAX')?.message).toContain(
      `elements nest deeper than ${MAX_XML_DEPTH} levels`,
    );
  });

  it('untrusted input: REQ-GRM-004 Q-122 deep skipped elements count against the element cap', () => {
    // The reviewer's case, at a lowered cap: <x/> at depth 4 used to cost one issue each, unbounded.
    const cap = 10_000;
    const head = `<acme:Order xmlns:acme="${NS}"><acme:Header id="1"><f><s>`;
    // Header, f and s are three elements, so this <x/> is the first past the cap.
    const crossing = head.length + (cap - 3) * 4;
    const input = `${head}${'<x/>'.repeat(2 * cap)}</s></f></acme:Header></acme:Order>`;
    const tokenizer = tokenizeXml(bytes(input), xmlDoc, 4096, { maxElements: cap });
    expect(tokenizer.failed).toBe(true);
    expect(tokenizer.issues.length).toBeLessThanOrEqual(MAX_XML_ISSUES + 2);
    expect(tokenizer.issues.at(-2)).toEqual({
      code: 'PARSE_SYNTAX',
      severity: 'error',
      message: `Invalid XML at line 1, byte ${crossing}: the document holds more than ${cap} elements`,
      segment: 1,
      offset: crossing,
    });
    expect(tokenizer.issues.at(-1)?.message).toContain('further issues were suppressed');
    // A cap above the tree contract's is not honoured.
    const raised = new XmlTokenizer(xmlDoc, { maxElements: MAX_XML_ELEMENTS + 10 });
    raised.write(bytes(`<acme:Order xmlns:acme="${NS}"><a/>`));
    expect(raised.failed).toBe(false);
  });

  it('untrusted input: REQ-GRM-004 Q-122 elements past MAX_TREE_NODES are PARSE_SYNTAX with line and byte offset', () => {
    // Many repeated field elements in one record, at the real cap, through the codec, which
    // drops the records of a document that failed. Crossing the real cap means tokenizing a
    // million elements: about 1.5 s locally, 3.5 s under coverage, and 20-25 s on a loaded CI
    // runner, so this one test gets its own timeout (the lowered-cap tests above cover the logic).
    const head = `<acme:Order xmlns:acme="${NS}">\n<acme:Header id="1">\n`;
    const crossing = head.length + (MAX_XML_ELEMENTS - 1) * 4;
    const input = `${head}${'<z/>'.repeat(MAX_XML_ELEMENTS)}</acme:Header></acme:Order>`;
    const result = xmlCodec.tokenize(bytes(input), { grammar: xmlDoc, checksum: '' });
    expect(result.records).toEqual([]);
    expect(result.issues.length).toBeLessThanOrEqual(MAX_XML_ISSUES + 2);
    expect(result.issues.find((i) => i.code === 'PARSE_SYNTAX')).toMatchObject({
      message: `Invalid XML at line 3, byte ${crossing}: the document holds more than ${MAX_XML_ELEMENTS} elements`,
      segment: 3,
      offset: crossing,
    });
  }, 60_000);

  it('untrusted input: REQ-GRM-004 unknown and repeated fields report at most MAX_XML_ISSUES issues, then one summary', () => {
    const extra = 5000;
    const input = ORDER.replace(
      '</acme:Header>',
      `${'<z>1</z>'.repeat(extra)}${'<acme:Buyer/>'.repeat(extra)}</acme:Header>`,
    );
    const tokenizer = tokenizeXml(bytes(input), xmlDoc);
    expect(tokenizer.failed).toBe(false);
    expect(tokenizer.issues).toHaveLength(MAX_XML_ISSUES + 1);
    expect(tokenizer.issues[0]?.message).toBe('Field z is not defined in the grammar');
    const summary = tokenizer.issues.at(-1);
    expect(summary).toMatchObject({ code: 'PARSE_STRUCTURE', severity: 'error', segment: 1 });
    expect(summary?.message).toContain(
      `${2 * extra - MAX_XML_ISSUES} further issues were suppressed`,
    );
    // The values are kept: their number is bounded by the element cap, not by the issue cap.
    expect(tokenizer.records[0]?.fields.z).toHaveLength(extra);

    const warn = xmlGrammar((doc) => ({
      ...doc,
      syntax: {
        ...doc.syntax,
        strictness: { unknownRecord: 'warn', length: 'error', mandatory: 'error', codes: 'warn' },
      },
    }));
    const warned = tokenizeXml(bytes(input), warn.grammar);
    expect(warned.issues).toHaveLength(MAX_XML_ISSUES + 1);
    expect(warned.issues.at(-1)?.severity).toBe('warning');
  });

  it('AC6 REQ-GRM-005 a large document fed in small chunks gives the single-buffer tree', () => {
    const lines = Array.from(
      { length: 2000 },
      (_, i) =>
        `<acme:Line number="${i + 1}"><acme:Item>Ärtikel-€-${i}</acme:Item><acme:Quantity>${i}.5</acme:Quantity></acme:Line>`,
    ).join('\n');
    const input = bytes(
      `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<acme:Order xmlns:acme="${NS}">\n<acme:Header id="PO-9"><acme:Date>2026-12-21</acme:Date></acme:Header>\n${lines}\n</acme:Order>\n`,
    );
    expect(input.length).toBeGreaterThan(200_000);
    const whole = tokenizeXml(input, xmlDoc);
    expect(whole.issues).toEqual([]);
    expect(whole.records).toHaveLength(2001);
    for (const size of [1, 7, 4096]) {
      const chunked = tokenizeXml(input, xmlDoc, size);
      expect(chunked.issues).toEqual([]);
      expect(chunked.records).toEqual(whole.records);
    }
  });

  it('AC6 a malformed document in chunks reports the same issue as in one buffer', () => {
    const input = bytes(`${ORDER.slice(0, -4)}x>`);
    expect(tokenizeXml(input, xmlDoc, 3).issues).toEqual(tokenizeXml(input, xmlDoc).issues);
  });

  it('AC7 REQ-GRM-006 canonical input is byte-equal after parse and serialize', () => {
    const written = write(parse(ORDER).tree);
    expect(dec.decode(written.bytes)).toBe(ORDER);
  });

  it('AC7 REQ-GRM-006 non-canonical input is semantically equal after a round trip', () => {
    const input = `<?xml version='1.0'?>\n<!-- c --><o:Order xmlns:o="${NS}">\n <o:Header id='PO-1'><?pi x?><o:Date><![CDATA[2026-12-21]]></o:Date></o:Header>\n <o:Line number="1"><o:Item>A&amp;B &lt;x&gt; &#233;</o:Item><o:Quantity>4</o:Quantity></o:Line></o:Order>`;
    const parsed = parse(input);
    expect(parsed.issues).toEqual([]);
    expect(childAt(childAt(parsed.tree, 1), 0).f['acme:Item']).toBe('A&B <x> é');
    const again = parse(write(parsed.tree).bytes);
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
  });

  it('REQ-GRM-006 repeated field elements become lists; repeat > 1 fields are always lists', () => {
    const input = ORDER.replace('</acme:Header>', '<acme:Ref>R1</acme:Ref></acme:Header>').replace(
      '<acme:Item>WIDGET-9</acme:Item>',
      '<acme:Item>A</acme:Item><acme:Item>B</acme:Item>',
    );
    const parsed = parse(input);
    expect(childAt(parsed.tree, 0).f['acme:Ref']).toEqual(['R1']);
    expect(childAt(childAt(parsed.tree, 1), 0).f['acme:Item']).toEqual(['A', 'B']);
    const text = dec.decode(write(parsed.tree).bytes);
    expect(text).toContain('<acme:Item>A</acme:Item><acme:Item>B</acme:Item>');
    expect(treeEquals(parse(text).tree, parsed.tree)).toBe(true);
  });

  it('REQ-GRM-006 empty values and empty composites round trip as empty elements', () => {
    const input = ORDER.replace('<acme:Name>ACME Buyer</acme:Name>', '')
      .replace(' gln="5412345000013"', '')
      .replace('<acme:Item>WIDGET-9</acme:Item>', '<acme:Item/>');
    const parsed = parse(input);
    expect(childAt(parsed.tree, 0).f['acme:Buyer']).toEqual({});
    expect(childAt(childAt(parsed.tree, 1), 0).f['acme:Item']).toBe('');
    const text = dec.decode(write(parsed.tree).bytes);
    expect(text).toContain('<acme:Buyer/>');
    expect(text).toContain('<acme:Item/>');
  });

  it('REQ-GRM-004 unknown fields and records are reported and kept', () => {
    const input = ORDER.replace(
      '</acme:Header>',
      '<acme:Extra a="1">x</acme:Extra></acme:Header><acme:Mystery k="v"/>',
    ).replace('<acme:Name>', '<acme:Phone>1</acme:Phone><acme:Name>');
    const parsed = parse(input);
    const header = parsed.tree.c?.[0] as Node;
    expect(header.f['acme:Extra']).toEqual({ '@a': '1' });
    expect(header.f['acme:Buyer']).toMatchObject({ 'acme:Phone': '1' });
    expect(parsed.issues.map((i) => [i.code, i.kind ?? i.message])).toEqual([
      ['PARSE_STRUCTURE', 'Field acme:Buyer.acme:Phone is not defined in the grammar'],
      ['PARSE_STRUCTURE', 'Field acme:Extra is not defined in the grammar'],
      ['PARSE_STRUCTURE', 'Text in composite field acme:Extra is not kept'],
      ['PARSE_STRUCTURE', 'record.unknown'],
    ]);
  });

  it('REQ-GRM-004 strictness unknownRecord warn makes tokenizer issues warnings', () => {
    const grammar = xmlGrammar((doc) => ({
      ...doc,
      syntax: {
        ...doc.syntax,
        strictness: { unknownRecord: 'warn', length: 'error', mandatory: 'error', codes: 'warn' },
      },
    }));
    const parsed = parse(
      ORDER.replace('</acme:Header>', '<acme:Extra>x</acme:Extra></acme:Header>'),
      grammar,
    );
    expect(parsed.issues.map((i) => i.severity)).toEqual(['warning']);
  });

  it('Q-166 content that is not representable is reported and left out', () => {
    const input = ORDER.replace(`xmlns:acme="${NS}">`, `xmlns:acme="${NS}" v="1">text`)
      .replace('<acme:Date>', 'loose<acme:Date x="1">')
      .replace(
        '<acme:Name>ACME Buyer</acme:Name>',
        '<acme:Name k="1">N<acme:Deep><acme:Deeper/></acme:Deep></acme:Name>',
      )
      .replace('</acme:Buyer>', '<acme:Name>again</acme:Name></acme:Buyer>');
    const parsed = parse(input);
    expect(parsed.issues.map((i) => i.message)).toEqual([
      'Attributes of the root element are not kept',
      'Text in the root element is not kept',
      'Field acme:Date is not a composite but has attributes or child elements',
      'Text in composite field acme:Date is not kept',
      'Element acme:Deep nests too deep to be a field; not kept',
      'Sub-field acme:Buyer.acme:Name has attributes or child elements; only its text is kept',
      'Sub-field acme:Buyer.acme:Name repeats; the first occurrence is kept',
      'Text in record acme:Header is not kept',
    ]);
    expect(childAt(parsed.tree, 0).f['acme:Buyer']).toEqual({
      '@gln': '5412345000013',
      'acme:Name': 'N',
    });
  });

  it('Q-166 a repeated composite keeps the first and reports; a composite then a value too', () => {
    const input = ORDER.replace(
      '</acme:Header>',
      '<acme:Buyer gln="2"/><acme:Buyer>plain</acme:Buyer></acme:Header>',
    );
    const parsed = parse(input);
    expect(parsed.issues.map((i) => i.message)).toEqual([
      'Composite field acme:Buyer repeats; the first occurrence is kept',
      'Text in composite field acme:Buyer is not kept',
      'Composite field acme:Buyer repeats; the first occurrence is kept',
    ]);
    const other = parse(
      ORDER.replace('</acme:Header>', '<acme:Zed a="1"/><acme:Zed>t</acme:Zed></acme:Header>'),
    );
    expect(other.issues.map((i) => i.message)).toContain(
      'Field acme:Zed repeats a composite; the first occurrence is kept',
    );
  });

  it('Q-079 __proto__ names are never written into a node', () => {
    const input = ORDER.replace(
      '</acme:Header>',
      '<__proto__>x</__proto__><acme:Zed __proto__="1"><__proto__>y</__proto__></acme:Zed></acme:Header>',
    ).replace(' id="PO-1"', ' id="PO-1" __proto__="z"');
    const header = parse(input).tree.c?.[0] as Node;
    expect(Object.hasOwn(header.f, '__proto__')).toBe(false);
    expect(header.f['acme:Zed']).toEqual({ '@__proto__': '1' });
    expect(header.f['@__proto__']).toBe('z');
  });

  it('writer: a tree without syntax.root uses the message type; groups flatten', () => {
    const grammar = xmlGrammar((doc) => {
      const { root: _root, ...syntax } = doc.syntax ?? {};
      return { ...doc, syntax };
    });
    const text = dec.decode(write({ rec: 'acme_order_v1', f: {}, c: [] }, grammar).bytes);
    expect(text).toBe(`<?xml version="1.0" encoding="UTF-8"?><acme_order_v1 xmlns:acme="${NS}"/>`);
  });

  it('writer: invalid names, list attributes and nested unknown nodes', () => {
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        {
          rec: 'acme:Header',
          f: {
            '@id': ['a', 'b'],
            '@bad name': 'x',
            'bad name': 'y',
            'acme:Buyer': { '@gln': 'G', '@bad name': 'z', 'bad name': 'w', 'acme:Other': 'o' },
          },
        },
        { rec: 'bad name', f: {} },
        { rec: 'acme:Wrapper', f: {}, c: [{ rec: 'acme:Inner', f: { 'acme:V': '1' } }] },
      ],
    };
    const written = write(tree);
    expect(written.issues.map((i) => i.message)).toEqual([
      'Attribute field @id must be a single value',
      'bad name is not a valid XML attribute name for this grammar; not written',
      'bad name is not a valid XML element name for this grammar; not written',
      'bad name is not a valid XML attribute name for this grammar; not written',
      'bad name is not a valid XML element name for this grammar; not written',
      'bad name is not a valid XML element name for this grammar; not written',
    ]);
    expect(dec.decode(written.bytes)).toContain(
      '<acme:Header><acme:Buyer gln="G"><acme:Other>o</acme:Other></acme:Buyer></acme:Header>' +
        '<acme:Wrapper><acme:Inner><acme:V>1</acme:V></acme:Inner></acme:Wrapper>',
    );
  });

  it('escapes &, <, > in text and quotes and whitespace in attributes', () => {
    expect(escapeText('a&b<c>d\re')).toBe('a&amp;b&lt;c&gt;d&#xD;e');
    expect(escapeAttribute(`"q" 'a' <&>\t\n\r`)).toBe(
      '&quot;q&quot; &apos;a&apos; &lt;&amp;&gt;&#x9;&#xA;&#xD;',
    );
  });

  it('AC3 AC7 REQ-GRM-009 a U+FEFF in text and attribute values round trips in both modes', () => {
    // Regression for the property below, fast-check seed 483216960, shrunk to item "\uFEFF".
    const tree: Node = {
      rec: 'acme_order_v1',
      f: {},
      c: [
        {
          rec: 'acme:Header',
          f: { '@id': '\uFEFF', 'acme:Date': '\uFEFF', 'acme:Buyer': { 'acme:Name': 'a\uFEFFb' } },
        },
        {
          rec: 'Lines',
          f: {},
          c: [{ rec: 'acme:Line', f: { '@number': '\uFEFF', 'acme:Item': '\uFEFF' } }],
        },
      ],
    };
    for (const pretty of [false, true]) {
      const written = write(tree, xmlGrammar(), pretty);
      expect(written.issues).toEqual([]);
      const back = parse(written.bytes);
      expect(back.issues).toEqual([]);
      expect(back.tree).toEqual(tree);
    }
  });

  it('AC3 AC7 property: generated text and attribute values round trip in both modes', () => {
    // Any XML character, including markup, quotes, CR, tabs and astral characters.
    const xmlChar = fc
      .integer({ min: 0x09, max: 0x10ffff })
      .filter(
        (cp) =>
          cp === 0x09 ||
          cp === 0x0a ||
          cp === 0x0d ||
          (cp >= 0x20 && cp <= 0xd7ff) ||
          (cp >= 0xe000 && cp <= 0xfffd) ||
          cp >= 0x10000,
      )
      .map((cp) => String.fromCodePoint(cp));
    const xmlText = fc
      .array(fc.oneof(xmlChar, fc.constantFrom('<', '&', '>', '"', "'", '\r', ']]>')), {
        maxLength: 20,
      })
      .map((parts) => parts.join(''));
    // Load the grammar once: the default argument of write and parse would look it up four
    // times a run, which was most of the test's time under coverage.
    const grammar = xmlGrammar();
    fc.assert(
      fc.property(xmlText, xmlText, xmlText, (id, item, name) => {
        const tree: Node = {
          rec: 'acme_order_v1',
          f: {},
          c: [
            {
              rec: 'acme:Header',
              f: {
                '@id': id,
                'acme:Date': item,
                'acme:Buyer': { '@gln': name, 'acme:Name': item },
              },
            },
            {
              rec: 'Lines',
              f: {},
              c: [
                {
                  rec: 'acme:Line',
                  f: { '@number': name, 'acme:Item': item, 'acme:Quantity': '1' },
                },
              ],
            },
          ],
        };
        for (const pretty of [false, true]) {
          const written = write(tree, grammar, pretty);
          expect(written.issues).toEqual([]);
          const back = parse(written.bytes, grammar);
          expect(back.issues).toEqual([]);
          expect(back.tree).toEqual(tree);
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe('WP-119 plain UTF-16 input without a byte order mark is big-endian (SPEC-Q-210)', () => {
  const be = (text: string) => Uint8Array.from(iconv.encode(text, 'utf-16be'));
  const le = (text: string) => Uint8Array.from(iconv.encode(text, 'utf-16le'));
  const declaring = (encoding: string, extra = '') =>
    ORDER.replace('encoding="UTF-8"?>', `encoding="${encoding}"?>${extra}`);
  // U+4E00 is 4E 00 in big-endian, which looks like little-endian ASCII to iconv-lite's guess.
  const CJK_COMMENT = `<!--${'一'.repeat(80)}-->`;
  const DOC = declaring('UTF-16', CJK_COMMENT);

  it('WP-119 AC2 REQ-GRM-009 a BOM-less big-endian document declaring UTF-16 parses', () => {
    const parsed = parse(be(declaring('UTF-16')));
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('WP-119 AC2 REQ-GRM-009 a document whose first characters make iconv-lite guess LE parses as BE', () => {
    // Regression: the decoder was iconv-lite's plain utf-16, which read this document as LE.
    expect(iconv.decode(Buffer.from(be(DOC)), 'utf-16')).not.toBe(DOC);
    const parsed = parse(be(DOC));
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(ORDER_TREE);
  });

  it('WP-119 AC2 REQ-GRM-009 BOM-less little-endian declaring UTF-16 gives parse errors, never read as LE', () => {
    for (const text of [declaring('UTF-16'), DOC]) {
      const parsed = parse(le(text));
      expect(parsed.issues.length).toBeGreaterThan(0);
      expect(parsed.issues.some((i) => i.severity === 'error')).toBe(true);
      expect(parsed.tree).not.toEqual(ORDER_TREE);
    }
  });

  it('WP-119 AC2 REQ-GRM-004 byte offsets count two bytes a unit in big-endian input', () => {
    const tokenizer = tokenizeXml(be(DOC), xmlDoc);
    expect(tokenizer.issues).toEqual([]);
    expect(tokenizer.records[0]?.offset).toBe(2 * DOC.indexOf('<acme:Header'));
  });

  it.each([
    ['UTF-16', DOC],
    ['UTF-16LE', declaring('UTF-16LE', CJK_COMMENT)],
    ['UTF-16BE', declaring('UTF-16BE', CJK_COMMENT)],
  ])(
    'WP-119 AC3 REQ-GRM-009 a BOM in either order decides the order of a %s document',
    (_, text) => {
      for (const input of [be(`\uFEFF${text}`), le(`\uFEFF${text}`)]) {
        const parsed = parse(input);
        expect(parsed.issues).toEqual([]);
        expect(parsed.tree).toEqual(ORDER_TREE);
      }
    },
  );

  it('WP-119 AC3 REQ-GRM-009 UTF-16LE and UTF-16BE documents read without a BOM, as before', () => {
    const lePlain = parse(le(declaring('UTF-16LE', CJK_COMMENT)));
    expect(lePlain.issues).toEqual([]);
    expect(lePlain.tree).toEqual(ORDER_TREE);
    const bePlain = parse(be(declaring('UTF-16BE', CJK_COMMENT)));
    expect(bePlain.issues).toEqual([]);
    expect(bePlain.tree).toEqual(ORDER_TREE);
  });

  it('WP-119 AC3 REQ-GRM-009 written UTF-16 output still reads back through its BOM', () => {
    const grammar = xmlGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax, charset: 'UTF-16' } }));
    const written = write(ORDER_TREE, grammar);
    expect(written.issues).toEqual([]);
    expect(parse(written.bytes, grammar).tree).toEqual(ORDER_TREE);
  });

  it('WP-119 AC4 REQ-GRM-005 the tree is the same whatever the chunk size, split units and pairs included', () => {
    const lines = Array.from(
      { length: 300 },
      (_, i) =>
        `<acme:Line number="${i + 1}"><acme:Item>${'😀'.repeat((i % 3) + 1)}一-${i}</acme:Item><acme:Quantity>${i}</acme:Quantity></acme:Line>`,
    ).join('\n');
    const text = `<?xml version="1.0" encoding="UTF-16"?>${CJK_COMMENT}\n<acme:Order xmlns:acme="${NS}">\n<acme:Header id="PO-9"><acme:Date>2026-12-21</acme:Date></acme:Header>\n${lines}\n</acme:Order>\n`;
    const input = be(text);
    const whole = tokenizeXml(input, xmlDoc);
    expect(whole.issues).toEqual([]);
    expect(whole.records).toHaveLength(301);
    expect(whole.records[2]?.fields).toEqual(expect.objectContaining({ 'acme:Item': '😀😀一-1' }));
    // 1 and 3 split code units; 2 and 6 split surrogate pairs between their two units.
    for (const size of [1, 2, 3, 5, 6, 511, 513, 4096]) {
      const chunked = tokenizeXml(input, xmlDoc, size);
      expect(chunked.issues).toEqual([]);
      expect(chunked.records).toEqual(whole.records);
    }
  });
});
