// The xlsx codec (WP-705): Q-743 (rows as CSV lines, cell conversion, writer rules), Q-938 (the
// in-repo SpreadsheetML reader on fflate) and Q-939 (cases Q-743 leaves open). Workbooks are built
// with `buildXlsxWorkbook`, the same package builder the codec's writer uses.
import type { GrammarDocument } from '@spur/grammar';
import { grammarSource, loadGrammar } from '@spur/grammar';
import { deflateSync, strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { IssueLog } from '../src/codecs/issue-log.ts';
import { isDateFormat, jsonUtf8Bytes } from '../src/codecs/xlsx/cells.ts';
import { openWorkbook } from '../src/codecs/xlsx/reader.ts';
import {
  buildXlsxWorkbook,
  createCodecRegistry,
  createXlsxCodec,
  hasErrors,
  type Issue,
  MAX_XLSX_CELL_CHARS,
  MAX_XLSX_PART_BYTES,
  MAX_XLSX_TEXT_BYTES,
  type Node,
  parseDocument,
  serializeDocument,
  treeEquals,
  type XlsxCell,
  type XlsxSheet,
  xlsxCodec,
} from '../src/index.ts';
import { sampleGrammar } from './property/helpers.ts';
import {
  amplifyingWorkbook,
  claimingParts,
  rawZip,
  wideRowsSheet,
  withSheet,
  workbookEntries,
} from './xlsx-zip.ts';

const grammar = sampleGrammar('xlsx');
const registry = createCodecRegistry();
const HEADER: XlsxCell[] = ['recordType', 'orderNumber', 'orderDate', 'buyer'];

/** The sample grammar with other syntax settings; an undefined value removes the setting. */
function withSyntax(syntax: Record<string, unknown>) {
  const merged: Record<string, unknown> = { ...grammar.grammar.syntax, ...syntax };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  const doc = { ...grammar.grammar, syntax: merged } as GrammarDocument;
  return loadGrammar('xlsx/acme_order_v1@1', grammarSource([doc])).compiled;
}

const orders = (rows: XlsxCell[][]): XlsxSheet => ({ name: 'Orders', rows: [HEADER, ...rows] });
const parse = (input: Uint8Array, g = grammar) => parseDocument(input, g, { registry });
/** The codec's own records and issues, without the structure engine's. */
function tokenize(input: Uint8Array, g = grammar) {
  const result = xlsxCodec.tokenize(input, g);
  const tokens = [...result.records];
  return { tokens, issues: result.issues };
}
const codes = (issues: readonly Issue[]) => issues.map((i) => `${i.severity}:${i.code}`);
/** Record nodes of a parsed tree, depth-first. */
const records = (node: Node): Node[] =>
  node.c === undefined ? [node] : node.c.flatMap((child) => records(child));

describe('WP-705 xlsx reader', () => {
  it('REQ-GRM-014 the default registry serves xlsx with tokenize and write, no scanEnvelope', () => {
    expect(registry.get('xlsx')).toBe(xlsxCodec);
    expect(xlsxCodec.scanEnvelope).toBeUndefined();
  });

  it('REQ-GRM-006 AC1 Q-743 rows map to records as CSV lines do, with typed cells as strings', () => {
    const input = buildXlsxWorkbook(
      [
        orders([
          ['HDR', 'PO-1', { date: '2026-12-21' }, 'ACME Buyer|Springfield'],
          ['LIN', 1, 'WIDGET-9', 12.5],
          ['LIN', 2, 'GADGET-3', 0.1 + 0.2],
          ['HDR', 'PO-2', { date: '2026-12-22T10:30:00' }, null, true],
          ['LIN', 3, 'BOLT-1', 1e21],
          ['LIN', -0, '', -4.25],
        ]),
      ],
      { sharedStrings: true },
    );
    const parsed = parse(input);
    expect(parsed.issues.filter((i) => i.code !== 'PARSE_STRUCTURE')).toEqual([]);
    expect(records(parsed.tree).map((r) => r.f)).toEqual([
      {
        recordType: 'HDR',
        orderNumber: 'PO-1',
        orderDate: '2026-12-21',
        buyer: { name: 'ACME Buyer', city: 'Springfield' },
      },
      { recordType: 'LIN', lineNumber: '1', item: 'WIDGET-9', quantity: '12.5' },
      { recordType: 'LIN', lineNumber: '2', item: 'GADGET-3', quantity: '0.30000000000000004' },
      // Column 5 is not defined for HDR: kept as `_5`, reported by unknownRecord strictness.
      { recordType: 'HDR', orderNumber: 'PO-2', orderDate: '2026-12-22T10:30:00', _5: 'true' },
      { recordType: 'LIN', lineNumber: '3', item: 'BOLT-1', quantity: '1000000000000000000000' },
      { recordType: 'LIN', lineNumber: '0', quantity: '-4.25' },
    ]);
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        recordId: 'HDR',
        field: '_5',
        segment: 5,
        message: 'Column 5 is not defined for record HDR (row 5)',
      }),
    ]);
  });

  it('REQ-GRM-006 AC1 inline strings, false booleans and edge spaces read as they are', () => {
    const input = buildXlsxWorkbook([
      orders([
        ['HDR', '  PO 7 ', { date: '2026-01-02' }, 'A & B <x>|_x0041_ "q"\r\nz'],
        ['LIN', 1, false, 3],
      ]),
    ]);
    const [hdr, lin] = records(parse(input).tree);
    expect(hdr?.f).toMatchObject({
      orderNumber: '  PO 7 ',
      buyer: { name: 'A & B <x>', city: '_x0041_ "q"\r\nz' },
    });
    expect(lin?.f.item).toBe('false');
  });

  it('REQ-GRM-004 a row without a record id is reported with its row number and skipped', () => {
    const input = buildXlsxWorkbook([
      orders([
        [null, 'PO-1'],
        ['HDR', 'PO-2'],
      ]),
    ]);
    const parsed = parse(input);
    expect(parsed.issues[0]).toMatchObject({
      code: 'PARSE_STRUCTURE',
      segment: 2,
      message: 'Row 2 has no record id in column 1',
    });
    expect(records(parsed.tree).map((r) => r.f.orderNumber)).toEqual(['PO-2']);
  });

  it('Q-939 point 4 blank rows and rows of empty cells are skipped', () => {
    const input = buildXlsxWorkbook([orders([['HDR', 'PO-1'], [], [null, ''], ['LIN', 1]])]);
    const parsed = parse(input);
    expect(parsed.issues.filter((i) => i.message.includes('record id'))).toEqual([]);
    expect(records(parsed.tree).map((r) => r.rec)).toEqual(['HDR', 'LIN']);
  });

  it('AC3 syntax.sheet selects a sheet by name and by 1-based index', () => {
    const notes: XlsxSheet = { name: 'Notes', rows: [['not an order']] };
    const input = buildXlsxWorkbook([notes, orders([['HDR', 'PO-9']])]);
    expect(records(parse(input).tree)[0]?.f.orderNumber).toBe('PO-9');
    const byIndex = parse(input, withSyntax({ sheet: 2 }));
    expect(records(byIndex.tree)[0]?.f.orderNumber).toBe('PO-9');
    // Without syntax.sheet the first sheet is read; its only row has no known record id.
    const first = parse(input, withSyntax({ sheet: undefined, header: false }));
    expect(first.issues[0]).toMatchObject({ code: 'PARSE_STRUCTURE' });
  });

  it('AC3 Q-939 point 5 a missing sheet is PARSE_STRUCTURE naming it; names match exactly', () => {
    const input = buildXlsxWorkbook([{ name: 'orders', rows: [['HDR']] }]);
    const byName = tokenize(input);
    expect(codes(byName.issues)).toEqual(['error:PARSE_STRUCTURE']);
    expect(byName.issues[0]?.message).toContain('Orders');
    expect(byName.tokens).toEqual([]);
    const byIndex = tokenize(input, withSyntax({ sheet: 3 }));
    expect(codes(byIndex.issues)).toEqual(['error:PARSE_STRUCTURE']);
    expect(byIndex.issues[0]?.message).toContain('3');
  });

  it('AC4 a formula cell yields its cached value and is never evaluated', () => {
    const input = buildXlsxWorkbook([
      orders([
        ['HDR', { formula: 'CONCAT("PO-","1")', cached: 'PO-1' }],
        ['LIN', { formula: '1+1', cached: 2 }, { formula: 'TRUE()', cached: true }, 7],
        // A cached value that differs from what the formula would give proves no evaluation.
        ['LIN', 3, 'X', { formula: '2*2', cached: 5 }],
      ]),
    ]);
    const parsed = parse(input);
    expect(parsed.issues).toEqual([]);
    expect(records(parsed.tree).map((r) => r.f)).toEqual([
      { recordType: 'HDR', orderNumber: 'PO-1' },
      { recordType: 'LIN', lineNumber: '2', item: 'true', quantity: '7' },
      { recordType: 'LIN', lineNumber: '3', item: 'X', quantity: '5' },
    ]);
  });

  it('AC4 a formula without a cached value yields an absent field and a warning', () => {
    const input = buildXlsxWorkbook([orders([['LIN', 1, 'X', { formula: 'B2*3' }]])]);
    const parsed = tokenize(input);
    expect(parsed.tokens[0]?.fields).toEqual({ recordType: 'LIN', lineNumber: '1', item: 'X' });
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_SYNTAX',
        severity: 'warning',
        segment: 2,
        message: 'Cell D2 has a formula without a cached value; formulas are not evaluated',
      }),
    ]);
  });

  it('Q-939 point 1 an error cell is an absent field with a warning', () => {
    const input = withCell(buildXlsxWorkbook([orders([['LIN', 1, 'X', 2]])]), 'D2', {
      xml: '<c r="D2" t="e"><f>1/0</f><v>#DIV/0!</v></c>',
    });
    const parsed = tokenize(input);
    expect(parsed.tokens[0]?.fields).toEqual({ recordType: 'LIN', lineNumber: '1', item: 'X' });
    expect(parsed.issues).toEqual([
      expect.objectContaining({ code: 'PARSE_SYNTAX', severity: 'warning', segment: 2 }),
    ]);
    expect(parsed.issues[0]?.message).not.toContain('DIV');
  });

  it('Q-939 point 2 dates follow the 1904 system, ISO cells and out-of-range serials', () => {
    const base = buildXlsxWorkbook([
      orders([
        ['HDR', 'PO-1', { date: '2026-12-21' }],
        ['HDR', 'PO-2', { date: '2026-12-21T23:59:59.6' }],
      ]),
    ]);
    const [a, b] = records(parse(base).tree);
    expect(a?.f.orderDate).toBe('2026-12-21');
    expect(b?.f.orderDate).toBe('2026-12-22');
    const in1904 = editPart(base, 'xl/workbook.xml', (xml) =>
      xml.replace('<sheets>', '<workbookPr date1904="1"/><sheets>'),
    );
    expect(records(parse(in1904).tree)[0]?.f.orderDate).toBe('2030-12-22');
    const iso = withCell(base, 'C2', { xml: '<c r="C2" t="d"><v>2026-03-04T00:00:00</v></c>' });
    expect(records(parse(iso).tree)[0]?.f.orderDate).toBe('2026-03-04');
    const isoTime = withCell(base, 'C2', { xml: '<c r="C2" t="d"><v>2026-03-04T05:06:07</v></c>' });
    expect(records(parse(isoTime).tree)[0]?.f.orderDate).toBe('2026-03-04T05:06:07');
    const huge = withCell(base, 'C2', { xml: '<c r="C2" s="1"><v>99999999</v></c>' });
    expect(records(parse(huge).tree)[0]?.f.orderDate).toBe('99999999');
    const timeOnly = withCell(base, 'C2', { xml: '<c r="C2" s="1"><v>0.5</v></c>' });
    expect(records(parse(timeOnly).tree)[0]?.f.orderDate).toBe('1899-12-30T12:00:00');
  });

  it('Q-939 point 3 date formats: built-in ids and custom codes', () => {
    expect(isDateFormat(14)).toBe(true);
    expect(isDateFormat(22)).toBe(true);
    expect(isDateFormat(46)).toBe(true);
    expect(isDateFormat(0)).toBe(false);
    expect(isDateFormat(2)).toBe(false);
    expect(isDateFormat(164, 'yyyy-mm-dd')).toBe(true);
    expect(isDateFormat(164, '[$-409]d mmm yy;@')).toBe(true);
    expect(isDateFormat(164, 'h:mm AM/PM')).toBe(true);
    expect(isDateFormat(164, '"Day "0')).toBe(false);
    expect(isDateFormat(164, '[Red]#,##0.00\\d;-0')).toBe(false);
    expect(isDateFormat(164, '0.00E+00')).toBe(false);
    expect(isDateFormat(164, '_(* #,##0_)')).toBe(false);
    expect(isDateFormat(164, 'General')).toBe(false);
    // A custom style on a cell reads as a date through styles.xml.
    const input = editPart(
      buildXlsxWorkbook([orders([['HDR', 'PO-1', { date: '2026-12-21' }]])]),
      'xl/styles.xml',
      (xml) =>
        xml
          .replace(
            '<fonts',
            '<numFmts count="1"><numFmt numFmtId="170" formatCode="dd/mm/yyyy"/></numFmts><fonts',
          )
          .replace('numFmtId="14"', 'numFmtId="170"'),
    );
    expect(records(parse(input).tree)[0]?.f.orderDate).toBe('2026-12-21');
  });

  it('AC5 a macro-enabled workbook is refused with PARSE_SYNTAX', () => {
    const plain = buildXlsxWorkbook([orders([['HDR', 'PO-1']])]);
    const macroType = editPart(plain, '[Content_Types].xml', (xml) =>
      xml.replace('sheet.main+xml', 'sheet.macroEnabled.main+xml'),
    );
    const vba = { ...unzipSync(plain), 'xl/vbaProject.bin': new Uint8Array([1, 2, 3]) };
    for (const input of [macroType, zipSync(vba)]) {
      const parsed = tokenize(input);
      expect(codes(parsed.issues)).toEqual(['error:PARSE_SYNTAX']);
      expect(parsed.issues[0]?.message).toContain('macro');
      expect(parsed.tokens).toEqual([]);
    }
  });

  it('AC5 a file that is not a zip, a broken zip and a zip without a workbook are PARSE_SYNTAX', () => {
    const plain = buildXlsxWorkbook([orders([['HDR', 'PO-1']])]);
    const broken = plain.slice(0, plain.length - 30);
    const noWorkbook = zipSync({ 'a.txt': strToU8('hello') });
    const badXml = editPart(plain, 'xl/workbook.xml', () => '<workbook><sheets>');
    const doctype = editPart(plain, 'xl/workbook.xml', (xml) =>
      xml.replace('<workbook', '<!DOCTYPE workbook [<!ENTITY a "b">]><workbook'),
    );
    const inputs = [new TextEncoder().encode('HDR,PO-1\r\n'), broken, noWorkbook, badXml, doctype];
    for (const input of inputs) {
      const parsed = tokenize(input);
      expect(codes(parsed.issues)).toEqual(['error:PARSE_SYNTAX']);
      expect(parsed.tokens).toEqual([]);
    }
  });

  it('Q-939 point 6 a part larger than the cap is refused before it is inflated', () => {
    const input = buildXlsxWorkbook([orders([['HDR', 'PO-1']])]);
    const small = createXlsxCodec({ maxPartBytes: 200 });
    const result = small.tokenize(input, grammar);
    expect([...result.records]).toEqual([]);
    expect(codes(result.issues)).toEqual(['error:PARSE_SYNTAX']);
    expect(result.issues[0]?.message).toContain('200');
  });

  it('AC6 REQ-GRM-004 a workbook past the node limit stops with the node-limit issue kept', () => {
    const rows: XlsxCell[][] = [['HDR', 'PO-1']];
    for (let i = 1; i <= 100; i++) rows.push(['LIN', i, 'X', 1]);
    const codec = createXlsxCodec({ maxNodes: 50 });
    const result = codec.tokenize(buildXlsxWorkbook([orders(rows)]), grammar);
    const tokens = [...result.records];
    // Root, ORDER group and HDR count 3 nodes; each LIN adds one: 47 fit under 50.
    expect(tokens).toHaveLength(48);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        segment: 50,
        message: 'Row 50 makes the tree hold more than 50 nodes; the rest of the sheet is not read',
      }),
    ]);
  });

  it('REQ-GRM-004 a cell past column XFD is PARSE_SYNTAX and skipped', () => {
    const input = withCell(buildXlsxWorkbook([orders([['HDR', 'PO-1']])]), 'B2', {
      xml: '<c r="B2" t="inlineStr"><is><t>PO-1</t></is></c><c r="XFE2"><v>1</v></c>',
    });
    const parsed = tokenize(input);
    expect(parsed.tokens[0]?.fields).toEqual({ recordType: 'HDR', orderNumber: 'PO-1' });
    expect(codes(parsed.issues)).toEqual(['error:PARSE_SYNTAX']);
  });
});

describe('WP-705 xlsx packages from other writers', () => {
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  /** A hand-made package: prefixed elements, odd targets and the parts a writer may leave out. */
  const pkg = (sheet: string, extra: Record<string, string> = {}): Uint8Array =>
    zipSync({
      '[Content_Types].xml': strToU8(
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/book/main.xml" ContentType="${CT}.template.main+xml"/></Types>`,
      ),
      '_rels/.rels': strToU8(
        `<Relationships xmlns="${PKG}"><Relationship Id="a" Type="${REL}/extendedProperties" Target="docProps/app.xml"/><Relationship Id="b" Type="${REL}/officeDocument" Target="/book/main.xml"/></Relationships>`,
      ),
      'book/main.xml': strToU8(
        `<x:workbook xmlns:x="${MAIN}" xmlns:rel="${REL}"><x:sheets><x:sheet name="Chart" sheetId="1" rel:id="c1"/><x:sheet name="NoRel" sheetId="2"/><x:sheet name="Orders" sheetId="3" rel:id="s1"/><x:sheet name="Gone" sheetId="4" rel:id="s2"/></x:sheets></x:workbook>`,
      ),
      'book/_rels/main.xml.rels': strToU8(
        `<Relationships xmlns="${PKG}"><Relationship Id="c1" Type="${REL}/chartsheet" Target="charts/c1.xml"/><Relationship Id="s1" Type="${REL}/worksheet" Target="./sheets/../sheets/one.xml"/><Relationship Id="s2" Type="${REL}/worksheet" Target="sheets/missing.xml"/><Relationship Id="h" Type="${REL}/hyperlink" Target="https://example.invalid/" TargetMode="External"/><Relationship Type="${REL}/theme" Target="theme.xml"/></Relationships>`,
      ),
      'book/sheets/one.xml': strToU8(sheet),
      ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, strToU8(v)])),
    });
  const ws = (rows: string) =>
    `<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`;

  it('REQ-GRM-004 prefixed parts, relative targets, rows and cells without references read', () => {
    const input = pkg(
      ws(
        '<row><c t="inlineStr"><is><t>HDR</t></is></c><c t="str"><f>X</f><v>PO-1</v></c><c><v></v></c></row>' +
          '<row r="x"><c t="inlineStr"><is><r><t>L</t></r><r><t>IN</t></r><rPh><t>ignored</t></rPh></is></c><c><v>1</v></c></row>',
      ),
    );
    const parsed = tokenize(input);
    expect(parsed.issues).toEqual([]);
    expect(parsed.tokens.map((t) => [t.segment, t.fields])).toEqual([
      [2, { recordType: 'LIN', lineNumber: '1' }],
    ]);
  });

  it('REQ-GRM-004 bad cell values are PARSE_SYNTAX errors naming the cell, never the value', () => {
    const input = pkg(
      ws(
        '<row r="2"><c r="A2" t="s"><v>7</v></c><c r="B2" t="b"><v>yes</v></c><c r="C2"><v>0x1F</v></c><c r="D2" t="s"><v></v></c><c r="9"><v>1</v></c><c r="E2"><v>1e999</v></c></row>',
      ),
    );
    const parsed = tokenize(input, withSyntax({ sheet: 'Orders', header: false }));
    expect(parsed.issues.map((i) => i.message)).toEqual([
      'Cell A2 points at a shared string the workbook does not have',
      'Cell B2 is not a valid boolean',
      'Cell C2 is not a valid number',
      'Cell D2 points at a shared string the workbook does not have',
      'A cell in row 2 is not in columns A to XFD; it is not read',
      'Cell E2 is not a valid number',
    ]);
    expect(parsed.issues.every((i) => i.code === 'PARSE_SYNTAX' && i.severity === 'error')).toBe(
      true,
    );
  });

  it('AC3 a chart sheet, a sheet without a relationship and a missing part are not worksheets', () => {
    const input = pkg(ws(''));
    for (const sheet of ['Chart', 'NoRel', 'Gone', 1]) {
      const parsed = tokenize(input, withSyntax({ sheet }));
      expect(codes(parsed.issues)).toEqual(['error:PARSE_STRUCTURE']);
      expect(parsed.issues[0]?.message).toMatch(/^Sheet .* is not a worksheet$/);
    }
  });

  it('REQ-GRM-009 a UTF-16 part with a byte order mark reads; invalid UTF-8 is PARSE_SYNTAX', () => {
    const utf16 = buildXlsxWorkbook([orders([['HDR', 'PO-ü']])]);
    const parts = unzipSync(utf16);
    const xml = strFromU8(parts['xl/worksheets/sheet1.xml'] as Uint8Array);
    const le = new Uint8Array(2 + xml.length * 2);
    le.set([0xff, 0xfe]);
    for (let i = 0; i < xml.length; i++) le[2 + i * 2] = xml.charCodeAt(i);
    parts['xl/worksheets/sheet1.xml'] = le;
    expect(tokenize(zipSync(parts)).tokens[0]?.fields.orderNumber).toBe('PO-ü');
    const be = new Uint8Array(le.length);
    for (let i = 0; i < le.length; i += 2) [be[i], be[i + 1]] = [le[i + 1] ?? 0, le[i] ?? 0];
    parts['xl/worksheets/sheet1.xml'] = be;
    expect(tokenize(zipSync(parts)).tokens[0]?.fields.orderNumber).toBe('PO-ü');
    parts['xl/worksheets/sheet1.xml'] = new Uint8Array([0x3c, 0x61, 0xff, 0x3e]);
    expect(codes(tokenize(zipSync(parts)).issues)).toEqual(['error:PARSE_SYNTAX']);
  });

  it('AC5 a package without content types or a workbook relationship is not a workbook', () => {
    const plain = unzipSync(buildXlsxWorkbook([orders([['HDR', 'PO-1']])]));
    const { '[Content_Types].xml': _types, ...noTypes } = plain;
    const { '_rels/.rels': _rels, ...noRels } = plain;
    for (const parts of [noTypes, noRels]) {
      const parsed = tokenize(zipSync(parts));
      expect(parsed.issues.map((i) => i.message)).toEqual(['The zip file is not an xlsx workbook']);
    }
  });
});

describe('WP-705 review: hostile workbooks', () => {
  const sheetOf = (xml: string) => withSheet(deflateSync(strToU8(xml)), strToU8(xml).length);

  it('S1 REQ-GRM-004 a lone cell at column XFD costs one entry, not 16,384', () => {
    const xml = wideRowsSheet(2000);
    const lines = [
      ...openWorkbook(withSheet(deflateSync(xml), xml.length), 1).rows(new IssueLog()),
    ];
    expect(lines).toHaveLength(2000);
    for (const line of lines) expect(Object.keys(line.cells)).toEqual(['16383']);
    // The row model reads it by key: the cell is an unknown column of an unknown record.
    const parsed = tokenize(withSheet(deflateSync(xml), xml.length), withSyntax({ header: false }));
    expect(parsed.tokens).toEqual([]);
  });

  it('S2 REQ-GRM-004 a part nesting deeper than MAX_XML_DEPTH is PARSE_SYNTAX', () => {
    const deep = sheetOf(`<worksheet><sheetData>${'<x>'.repeat(400)}`);
    expect(tokenize(deep).issues.map((i) => i.message)).toEqual([
      'The worksheet nests deeper than 256 elements',
    ]);
    const strings = editPart(
      buildXlsxWorkbook([orders([['HDR', 'PO-1']])], { sharedStrings: true }),
      'xl/sharedStrings.xml',
      () => `<sst>${'<si>'.repeat(300)}`,
    );
    expect(tokenize(strings).issues.map((i) => i.message)).toEqual([
      'The shared strings part nests deeper than 256 elements',
    ]);
  });

  it('S3 Q-939 point 6 declared sizes are not trusted: past the cap refused, under it read', () => {
    const over = tokenize(claimingParts(MAX_XLSX_PART_BYTES + 1));
    expect(codes(over.issues)).toEqual(['error:PARSE_SYNTAX']);
    expect(over.issues[0]?.message).toBe(
      `The worksheet declares more than ${MAX_XLSX_PART_BYTES} bytes; it is not read`,
    );
    // Three parts each claiming 60 MiB with tiny real data read as their real data.
    const under = tokenize(claimingParts(60 * 1024 * 1024), withSyntax({ header: false }));
    expect(under.issues).toEqual([]);
    expect(under.tokens.map((t) => t.id)).toEqual(['HDR']);
  });

  it('S3 Q-939 point 6 the bytes inflated across all parts are capped', () => {
    const input = buildXlsxWorkbook([orders([['HDR', 'PO-1']])]);
    const result = createXlsxCodec({ maxTotalBytes: 1000 }).tokenize(input, grammar);
    expect([...result.records]).toEqual([]);
    expect(codes(result.issues)).toEqual(['error:PARSE_SYNTAX']);
    expect(result.issues[0]?.message).toBe('The workbook inflates past 1000 bytes; it is not read');
  });

  it('S4 Q-939 point 6 a part inflating past its declared size is refused', () => {
    const xml = strToU8(`<worksheet><sheetData>${' '.repeat(10_000)}</sheetData></worksheet>`);
    const parsed = tokenize(withSheet(deflateSync(xml), 2000));
    expect(parsed.issues.map((i) => i.message)).toEqual([
      'The worksheet inflates past 2000 bytes; it is not read',
    ]);
  });

  it('S5 issues never echo a cell reference or a part name from the file', () => {
    const ref = sheetOf(
      '<worksheet><sheetData><row r="2"><c r="SECRET-PAYLOAD" t="b"><v>1</v></c><c r="B2" t="b"><v>2</v></c></row></sheetData></worksheet>',
    );
    const refIssues = tokenize(ref).issues;
    expect(refIssues.map((i) => i.message)).toEqual([
      'A cell in row 2 is not in columns A to XFD; it is not read',
      'Cell B2 is not a valid boolean',
    ]);
    const named = rawZip(
      workbookEntries().map((e) => {
        if (e.name === 'xl/_rels/workbook.xml.rels') {
          const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/SECRET-NAME.xml"/></Relationships>`;
          return { name: e.name, data: deflateSync(strToU8(rels)), size: rels.length };
        }
        if (e.name !== 'xl/worksheets/sheet1.xml') return e;
        return {
          name: 'xl/worksheets/SECRET-NAME.xml',
          data: deflateSync(strToU8('<a>')),
          size: 3,
        };
      }),
    );
    const namedIssues = tokenize(named).issues;
    expect(codes(namedIssues)).toEqual(['error:PARSE_SYNTAX']);
    for (const issue of [...refIssues, ...namedIssues])
      expect(issue.message).not.toContain('SECRET');
  });

  it('REQ-GRM-004 the zip container: zip64, stored entries and broken directories', () => {
    const header = withSyntax({ header: false });
    const ids = (input: Uint8Array) => tokenize(input, header).tokens.map((t) => t.id);
    expect(ids(rawZip(workbookEntries(), { zip64: true }))).toEqual(['HDR']);
    const stored = zipSync(unzipSync(buildXlsxWorkbook([orders([])])), { level: 0 });
    expect(tokenize(stored).issues).toEqual([]);
    const storedCapped = createXlsxCodec({ maxTotalBytes: 500 }).tokenize(stored, grammar);
    expect(storedCapped.issues.map((i) => i.message)).toEqual([
      'The workbook inflates past 500 bytes; it is not read',
    ]);
    const plain = rawZip(workbookEntries());
    /** The central directory entry of the worksheet, found by its name. */
    const central = (zip: Uint8Array): number => {
      const name = new TextEncoder().encode('xl/worksheets/sheet1.xml');
      for (let at = zip.length - 22; at > 0; at--) {
        if (zip[at] === 0x50 && zip[at + 1] === 0x4b && zip[at + 2] === 1 && zip[at + 3] === 2) {
          if (name.every((b, i) => zip[at + 46 + i] === b)) return at;
        }
      }
      throw new Error('no entry');
    };
    const patched = (edit: (zip: Uint8Array, view: DataView) => void): Uint8Array => {
      const zip = plain.slice();
      edit(zip, new DataView(zip.buffer));
      return zip;
    };
    const message = (input: Uint8Array) => tokenize(input).issues.map((i) => i.message);
    const encrypted = patched((z, v) => v.setUint16(central(z) + 8, 1, true));
    expect(message(encrypted)).toEqual(['The zip file is encrypted; it is not read']);
    const method = patched((z, v) => v.setUint16(central(z) + 10, 12, true));
    expect(message(method)).toEqual(['The worksheet uses a compression method xlsx does not']);
    const local = patched((z, v) => v.setUint32(v.getUint32(central(z) + 42, true), 0, true));
    const offset = patched((z, v) => v.setUint32(z.length - 6, 0x7fffffff, true));
    const noEnd = new Uint8Array([0x50, 0x4b, 3, 4, ...new Array(40).fill(0)]);
    for (const input of [local, offset, noEnd]) {
      expect(message(input)).toEqual(['The input is not a readable zip file']);
    }
    const garbage = withSheet(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]), 100);
    expect(message(garbage)).toEqual(['The worksheet is not valid deflate data']);
  });

  it('S6 SPEC-Q-939 a cell over 32,767 characters is refused; the rest of the row is read', () => {
    const long = 'x'.repeat(MAX_XLSX_CELL_CHARS + 1);
    const ok = 'y'.repeat(MAX_XLSX_CELL_CHARS);
    for (const sharedStrings of [true, false]) {
      const input = buildXlsxWorkbook([orders([['HDR', long, null, ok]])], { sharedStrings });
      const parsed = tokenize(input);
      expect(parsed.issues.map((i) => i.message)).toEqual([
        `Cell B2 holds more than ${MAX_XLSX_CELL_CHARS} characters; it is not read`,
      ]);
      expect(parsed.tokens[0]?.fields).toEqual({ recordType: 'HDR', buyer: { name: ok } });
    }
  });

  it('S6 SPEC-Q-939 the cell text one read emits is capped, shared-string references at full length', () => {
    const rows: XlsxCell[][] = Array.from({ length: 10 }, (_, i) => [
      'HDR',
      `PO-${i}`,
      null,
      'N'.repeat(20),
    ]);
    const input = buildXlsxWorkbook([orders(rows)], { sharedStrings: true });
    // The header row costs 35 bytes and each order row 27: row 4 passes 100.
    const result = createXlsxCodec({ maxTextBytes: 100 }).tokenize(input, grammar);
    expect([...result.records].map((t) => t.fields.orderNumber)).toEqual(['PO-0', 'PO-1']);
    expect(result.issues).toEqual([
      {
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        message:
          'Row 4 makes the cell text pass 100 bytes as stored; the rest of the sheet is not read',
        segment: 4,
      },
    ]);
  });

  it('S6 SPEC-Q-939 the review probes: 4 MiB x 110 and 8 MiB x 200 shared-string references', () => {
    for (const [chars, rows] of [
      [4 * 1024 * 1024, 110],
      [8 * 1024 * 1024, 200],
    ] as const) {
      const parsed = parse(amplifyingWorkbook(chars, rows));
      const tooLong = parsed.issues.filter((i) => i.message.includes('characters; it is not read'));
      expect(tooLong).toHaveLength(rows);
      // What the parse stage stores is small: the string never reaches the tree.
      expect(JSON.stringify(parsed.tree).length).toBeLessThan(100_000);
    }
    // Strings within the cell limit stop at the text cap instead.
    const capped = tokenize(amplifyingWorkbook(MAX_XLSX_CELL_CHARS, 2100));
    const stop = capped.issues.filter((i) => i.message.includes(`pass ${MAX_XLSX_TEXT_BYTES}`));
    expect(stop.map((i) => `${i.severity}:${i.code}`)).toEqual(['error:PARSE_STRUCTURE']);
    expect(capped.tokens.length).toBeLessThan(2100);
  });

  it('S6 SPEC-Q-939 jsonUtf8Bytes is the length of the JSON string value in UTF-8', () => {
    const samples = [
      '',
      'plain ASCII ~',
      '"quoted" and \\ back\\slashed',
      Array.from({ length: 0x80 }, (_, i) => String.fromCharCode(i)).join(''),
      'ÄÖÜ ß é £ ×',
      '€ 中文 日本語 ✓',
      '𝄞 music 😀',
      'lone \uD800 high and \uDC00 low, and \uDBFF at the end\uDBFF',
    ];
    const enc = new TextEncoder();
    for (const text of samples) {
      expect(jsonUtf8Bytes(text), JSON.stringify(text)).toBe(
        enc.encode(JSON.stringify(text)).length - 2,
      );
    }
  });

  it('S6 SPEC-Q-939 the text cap weighs characters as stored: control characters cost 6 bytes', () => {
    // 32,767 U+0001, stored in the part as `_x0001_` escapes and in JSON as `\u0001`.
    const control = amplifyingWorkbook(MAX_XLSX_CELL_CHARS, 2100, '\u0001');
    const tokens = tokenize(control).tokens.length;
    // Each reference costs 196,602 bytes: about 341 rows fit under 64 MiB, not 2,048.
    expect(tokens).toBeGreaterThan(330);
    expect(tokens).toBeLessThan(345);
    const euro = tokenize(amplifyingWorkbook(MAX_XLSX_CELL_CHARS, 2100, '€')).tokens.length;
    expect(euro).toBeGreaterThan(670);
    expect(euro).toBeLessThan(690);
  });

  it('AC5 a file without the zip signature is refused before any zip parsing', () => {
    const parsed = tokenize(new TextEncoder().encode('HDR,PO-1\r\n'));
    expect(parsed.issues.map((i) => i.message)).toEqual([
      'The input is not a zip file; xlsx needs an Office Open XML workbook',
    ]);
  });
});

describe('WP-705 xlsx writer', () => {
  const tree: Node = {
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
              orderNumber: ' PO-1',
              orderDate: '2026-12-21',
              buyer: { name: 'ACME <Buyer>', city: 'Spring\tfield' },
            },
          },
          {
            rec: 'LIN',
            f: { recordType: 'LIN', lineNumber: '1', item: '00042', quantity: '12.5' },
          },
          { rec: 'LIN', f: { recordType: 'LIN', lineNumber: '2', item: 'B', quantity: '-3' } },
        ],
      },
    ],
  };

  it('REQ-GRM-006 AC2 write then read gives a semantically equal tree', () => {
    const written = serializeDocument(tree, grammar, { registry });
    expect(written.issues).toEqual([]);
    const parsed = parse(written.bytes);
    expect(parsed.issues).toEqual([]);
    expect(treeEquals(parsed.tree, tree)).toBe(true);
    // Canonical: writing the read tree again gives the same bytes.
    const again = serializeDocument(parsed.tree, grammar, { registry });
    expect(Buffer.from(again.bytes).equals(Buffer.from(written.bytes))).toBe(true);
  });

  it('Q-743 point 4 one sheet named by syntax.sheet, a header row, text and number cells', () => {
    const parts = unzipSync(serializeDocument(tree, grammar, { registry }).bytes);
    const workbook = strFromU8(parts['xl/workbook.xml'] as Uint8Array);
    expect(workbook.match(/<sheet /g)).toHaveLength(1);
    expect(workbook).toContain('name="Orders"');
    const sheet = strFromU8(parts['xl/worksheets/sheet1.xml'] as Uint8Array);
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t xml:space="preserve">recordType</t>');
    // AN and ID fields are text (leading zeros kept); N and R fields are numbers.
    expect(sheet).toContain('<c r="C3" t="inlineStr"><is><t xml:space="preserve">00042</t>');
    expect(sheet).toContain('<c r="B3"><v>1</v></c>');
    expect(sheet).toContain('<c r="D3"><v>12.5</v></c>');
    expect(sheet).toContain('<c r="D4"><v>-3</v></c>');
    expect(sheet).toContain('ACME &lt;Buyer&gt;|Spring\tfield');
  });

  it('Q-743 point 4 the default sheet name is Sheet1; an index writes Sheet1 with a warning', () => {
    const unnamed = serializeDocument(tree, withSyntax({ sheet: undefined }), { registry });
    expect(unnamed.issues).toEqual([]);
    const names = (bytes: Uint8Array) =>
      strFromU8(unzipSync(bytes)['xl/workbook.xml'] as Uint8Array).match(/name="[^"]*"/g);
    expect(names(unnamed.bytes)).toEqual(['name="Sheet1"']);
    const indexed = serializeDocument(tree, withSyntax({ sheet: 2 }), { registry });
    expect(names(indexed.bytes)).toEqual(['name="Sheet1"']);
    expect(codes(indexed.issues)).toEqual(['warning:SERIALIZE_INVALID']);
  });

  it('Q-939 point 7 a number a double cannot hold is written as text, keeping every digit', () => {
    const long = structuredClone(tree);
    const lin = long.c?.[0]?.c?.[1] as Node;
    lin.f.quantity = '9007199254740993';
    const written = serializeDocument(long, grammar, { registry });
    const sheet = strFromU8(unzipSync(written.bytes)['xl/worksheets/sheet1.xml'] as Uint8Array);
    expect(sheet).toContain(
      '<c r="D3" t="inlineStr"><is><t xml:space="preserve">9007199254740993<',
    );
    expect(records(parse(written.bytes).tree)[1]?.f.quantity).toBe('9007199254740993');
  });

  it('REQ-GRM-010 an R value in a comma-mark grammar is a number cell and reads back with a dot', () => {
    const comma = withSyntax({ decimalMark: ',' });
    const value = structuredClone(tree);
    const lin = value.c?.[0]?.c?.[1] as Node;
    lin.f.quantity = '12,5';
    const written = serializeDocument(value, comma, { registry });
    expect(written.issues).toEqual([]);
    const sheet = strFromU8(unzipSync(written.bytes)['xl/worksheets/sheet1.xml'] as Uint8Array);
    expect(sheet).toContain('<c r="D3"><v>12.5</v></c>');
  });

  it('REQ-GRM-009 control characters are encoded and read back; lone surrogates are refused', () => {
    const odd = structuredClone(tree);
    const hdr = odd.c?.[0]?.c?.[0] as Node;
    hdr.f.orderNumber = 'a\u0001b\rc_x0041_';
    const written = serializeDocument(odd, grammar, { registry });
    expect(written.issues).toEqual([]);
    expect(records(parse(written.bytes).tree)[0]?.f.orderNumber).toBe('a\u0001b\rc_x0041_');
    hdr.f.orderNumber = 'a\uD800b';
    const refused = serializeDocument(odd, grammar, { registry });
    expect(codes(refused.issues)).toEqual(['error:FIELD_INVALID']);
    expect(refused.bytes).toHaveLength(0);
  });

  it('SERIALIZE_INVALID a sheet name Excel refuses is reported and nothing is written', () => {
    const written = serializeDocument(tree, withSyntax({ sheet: 'a/b' }), { registry });
    expect(hasErrors(written.issues)).toBe(true);
    expect(codes(written.issues)).toEqual(['error:SERIALIZE_INVALID']);
    expect(written.bytes).toHaveLength(0);
  });
});

/** Rewrites one part of a workbook. */
function editPart(input: Uint8Array, name: string, edit: (xml: string) => string): Uint8Array {
  const parts = unzipSync(input);
  parts[name] = strToU8(edit(strFromU8(parts[name] ?? new Uint8Array())));
  return zipSync(parts);
}

/** Replaces the cell at `ref` in the first worksheet with raw XML. */
function withCell(input: Uint8Array, ref: string, cell: { xml: string }): Uint8Array {
  return editPart(input, 'xl/worksheets/sheet1.xml', (xml) =>
    xml.replace(new RegExp(`<c r="${ref}"[^>]*?(/>|>.*?</c>)`), cell.xml),
  );
}
