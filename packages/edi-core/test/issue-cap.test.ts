// WP-115: the Q-183 rule of REQ-GRM-004 for every codec. A parse or write keeps at most 1,000
// issues, then one summary with the worst suppressed severity; the issue that stops reading is
// kept after the 1,000 and before the summary; every streaming codec bounds the tree node count
// itself, conservatively, so the tree it feeds the structure engine passes `parseTree` (Q-122).
import type { EffectiveGrammar, StructureNode } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { ByteCounter } from '../src/codecs/csv/bytes.ts';
import { csvDialect } from '../src/codecs/csv/dialect.ts';
import { CsvRecordReader } from '../src/codecs/csv/reader.ts';
import { tokenizeCsv } from '../src/codecs/csv/tokenizer.ts';
import { fixedLayout } from '../src/codecs/fixed/layout.ts';
import { tokenizeFixed } from '../src/codecs/fixed/reader.ts';
import { GrammarTokenizer } from '../src/codecs/json/grammar-mode.ts';
import { readJson } from '../src/codecs/json/reader.ts';
import { NodeBound } from '../src/codecs/node-bound.ts';
import {
  csvCodec,
  EDIFACT_LIMITS,
  type EditypeCodec,
  edifactCodec,
  fixedCodec,
  type Issue,
  IssueLog,
  jsonCodec,
  MAX_CODEC_ISSUES,
  MAX_EDIFACT_ISSUES,
  MAX_TREE_NODES,
  type Node,
  parseJsonSchemaless,
  parseTree,
  type RecordToken,
  tokenizeX12,
  tokenizeXml,
  x12Codec,
  xmlCodec,
} from '../src/index.ts';
import { buildTree } from '../src/structure/tree-builder.ts';
import { csvOrderDoc, csvOrderGrammar } from './csv-grammar.ts';
import { fixedGrammar } from './fixed-grammar.ts';
import { ordersGrammar } from './grammar.ts';
import { acmeDoc, acmeGrammar } from './json-grammar.ts';
import { demoDoc, demoGrammar } from './x12-grammar.ts';
import { demoInterchange } from './x12-interchange.ts';
import { xmlDoc, xmlGrammar } from './xml-grammar.ts';

const PROBLEMS = 1500;
const SUPPRESSED = PROBLEMS - MAX_CODEC_ISSUES;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const latin1 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'latin1'));
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const grammarOf = (g: EffectiveGrammar) => ({ grammar: g.grammar, checksum: g.checksum });

/** Issues are 1,000 kept ones, optionally the stopping one, then the summary of the rest. */
function expectCapped(
  issues: readonly Issue[],
  severity: Issue['severity'],
  stop?: Partial<Issue>,
): void {
  const extra = stop === undefined ? 0 : 1;
  expect(issues).toHaveLength(MAX_CODEC_ISSUES + extra + 1);
  if (stop !== undefined) expect(issues[MAX_CODEC_ISSUES]).toMatchObject(stop);
  const summary = issues.at(-1);
  expect(summary?.severity).toBe(severity);
  expect(summary?.message).toBe(
    `${SUPPRESSED} further issues were suppressed after the first ${MAX_CODEC_ISSUES}`,
  );
}

function countNodes(node: Node): number {
  return 1 + (node.c ?? []).reduce((sum, child) => sum + countNodes(child), 0);
}

/** Builds the tree from the records kept; it must pass the tree contract within `cap` nodes. */
function expectTreeWithin(grammar: EffectiveGrammar, records: Iterable<RecordToken>, cap: number) {
  const tree = buildTree(grammar, records).tree;
  expect(() => parseTree(tree)).not.toThrow();
  expect(countNodes(tree)).toBeLessThanOrEqual(cap);
  return tree;
}

const stopAt = (segment: number, offset: number): Partial<Issue> => ({
  code: 'PARSE_STRUCTURE',
  severity: 'error',
  segment,
  offset,
});

describe('shared issue log (WP-115)', () => {
  it('REQ-GRM-004 Q-183 the EDIFACT cap is the shared codec cap', () => {
    expect(MAX_CODEC_ISSUES).toBe(1000);
    expect(MAX_EDIFACT_ISSUES).toBe(MAX_CODEC_ISSUES);
  });

  it('REQ-GRM-004 Q-183 keep puts the stopping issue before the summary, past the limit too', () => {
    const log = new IssueLog([], 2);
    const issue = (severity: Issue['severity'], message: string): Issue => ({
      code: 'PARSE_SYNTAX',
      severity,
      message,
    });
    log.push(issue('warning', 'a'));
    log.keep(issue('error', 'stop before the limit'));
    log.push(issue('warning', 'b'));
    log.push(issue('warning', 'c'));
    log.keep(issue('error', 'stop past the limit'));
    expect(log.issues.map((i) => [i.message, i.severity])).toEqual([
      ['a', 'warning'],
      ['stop before the limit', 'error'],
      ['stop past the limit', 'error'],
      ['2 further issues were suppressed after the first 2', 'warning'],
    ]);
  });

  it('REQ-GRM-004 Q-183 NodeBound never raises the tree contract cap', () => {
    const bound = new NodeBound(new Map([['G', 2]]), MAX_TREE_NODES + 10);
    expect(bound.max).toBe(MAX_TREE_NODES);
    const small = new NodeBound(new Map([['G', 2]]), 4);
    expect([small.take('G'), small.take('X'), small.take('G')]).toEqual([true, true, false]);
  });
});

describe('CSV codec (WP-115)', () => {
  const warn = csvOrderGrammar((doc) => ({
    ...doc,
    syntax: { ...doc.syntax, strictness: { ...doc.syntax?.strictness, unknownRecord: 'warn' } },
  }));
  /** An item line with one column the grammar does not define: one warning under `warn`. */
  const extra = (n: number) => `LIN,${n},W,4,1.00,X`;
  /** Text after a closing quote: one `PARSE_SYNTAX` error. */
  const badQuote = (n: number) => `LIN,${n},"W"Z,4,1.00`;

  it('REQ-GRM-004 Q-183 AC1 csv keeps 1000 issues and one summary with the worst severity', () => {
    const lines = ['HDR,PO-1,20261221,B|C', ...range(PROBLEMS - 1).map(extra), badQuote(0)];
    const result = csvCodec.tokenize(utf8(`${lines.join('\n')}\n`), grammarOf(warn));
    expect([...result.records]).toHaveLength(PROBLEMS + 1);
    expect(result.issues[0]).toMatchObject({ severity: 'warning', segment: 2 });
    expectCapped(result.issues, 'error');
    const warnings = ['HDR,PO-1,20261221,B|C', ...range(PROBLEMS).map(extra)];
    const quiet = csvCodec.tokenize(utf8(warnings.join('\n')), grammarOf(warn));
    [...quiet.records];
    expectCapped(quiet.issues, 'warning');
  });

  it('REQ-GRM-004 Q-183 AC2 csv keeps an unterminated quote that ends tokenizing', () => {
    const lines = ['HDR,PO-1,20261221,B|C', ...range(PROBLEMS).map(extra), 'LIN,9,"open'];
    const text = lines.join('\n');
    const result = csvCodec.tokenize(utf8(text), grammarOf(warn));
    [...result.records];
    expectCapped(result.issues, 'warning', {
      code: 'PARSE_SYNTAX',
      message: `Unterminated quoted field at line ${PROBLEMS + 2}`,
      segment: PROBLEMS + 2,
      offset: text.indexOf('"open'),
    });
  });

  it('REQ-GRM-004 Q-183 AC2 csv keeps the node bound stop after 1000 issues', () => {
    // The line that passes the cap has no problem of its own.
    const lines = ['HDR,PO-1,20261221,B|C', ...range(PROBLEMS).map(extra), 'LIN,9,W,4,1.00'];
    const text = `${lines.join('\n')}\n`;
    const dialect = csvDialect(warn.grammar);
    const log = new IssueLog();
    // Root, ORDER and HDR, then one node per LIN: the last LIN line passes the cap.
    const cap = 3 + PROBLEMS;
    const reader = new CsvRecordReader(dialect, log, cap);
    const lines$ = tokenizeCsv(text, dialect, new ByteCounter(text, 'utf-8', 0), log);
    const records = [...reader.records(lines$)];
    expect(records).toHaveLength(1 + PROBLEMS);
    const last = PROBLEMS + 2;
    expectCapped(log.issues, 'warning', stopAt(last, text.lastIndexOf('LIN')));
    expect(log.issues[MAX_CODEC_ISSUES]?.message).toContain(`more than ${cap} nodes`);
  });

  it('REQ-GRM-004 REQ-CON-003 Q-122 AC4 csv stops before the tree passes the node cap', () => {
    const lines = range(5).flatMap((n) => [`HDR,PO-${n},20261221,B|C`, extra(n)]);
    const text = `${lines.join('\n')}\n`;
    const dialect = csvDialect(csvOrderDoc);
    const log = new IssueLog();
    // Root, then three per order (ORDER, HDR, LIN): the fourth HDR, line 7, passes 10.
    const reader = new CsvRecordReader(dialect, log, 10);
    const records = [
      ...reader.records(tokenizeCsv(text, dialect, new ByteCounter(text, 'utf-8', 0), log)),
    ];
    expect(records).toHaveLength(6);
    const stops = log.issues.filter((i) => i.code === 'PARSE_STRUCTURE' && !i.field);
    expect(stops).toEqual([expect.objectContaining(stopAt(7, text.indexOf('HDR,PO-3')))]);
    expectTreeWithin(csvOrderGrammar(), records, 10);
  });

  it('REQ-GRM-004 Q-183 a charset error that stops reading is kept', () => {
    const latin = csvOrderGrammar((doc) => ({ ...doc, syntax: { ...doc.syntax } }));
    const result = csvCodec.tokenize(new Uint8Array([0xff, 0xfe, 0x00]), grammarOf(latin));
    expect(result.issues).toEqual([expect.objectContaining({ code: 'PARSE_SYNTAX' })]);
  });
});

describe('fixed-width codec (WP-115)', () => {
  const warn = fixedGrammar((doc) => ({
    ...doc,
    syntax: { ...doc.syntax, strictness: { ...doc.syntax?.strictness, length: 'warn' } },
  }));
  const hdr = `HDR${'PO-1'.padEnd(10)}20261221${'1 Main Street'.padEnd(35)}${'Town'.padEnd(35)} `;
  /** A LIN line two characters too long: one warning under `length: warn`. */
  const long = (n: number) =>
    `LIN${String(n).padStart(6, '0')}${'X'.padEnd(12)}${'1'.padStart(9, '0')}XX`;

  it('REQ-GRM-004 Q-183 AC1 fixed keeps 1000 issues and one summary with the worst severity', () => {
    // The empty line is an error under `unknownRecord` (SPEC-Q-162), among the suppressed ones.
    const lines = [hdr, ...range(PROBLEMS - 2).map(long), '', long(0)];
    const result = fixedCodec.tokenize(latin1(`${lines.join('\n')}\n`), grammarOf(warn));
    // Every line but the empty one is a record.
    expect([...result.records]).toHaveLength(PROBLEMS);
    expectCapped(result.issues, 'error');
    const quiet = fixedCodec.tokenize(
      latin1([hdr, ...range(PROBLEMS).map(long)].join('\n')),
      grammarOf(warn),
    );
    [...quiet.records];
    expectCapped(quiet.issues, 'warning');
  });

  it('REQ-GRM-004 Q-183 AC2 fixed keeps the node bound stop after 1000 issues', () => {
    // The line that passes the cap has no problem of its own.
    const lines = [hdr, ...range(PROBLEMS).map(long), long(0).slice(0, -2)];
    const text = `${lines.join('\n')}\n`;
    // Root and HDR, then a LINES group and a LIN per line: the last line passes the cap.
    const cap = 2 + 2 * PROBLEMS;
    const tokens = tokenizeFixed(latin1(text), fixedLayout(warn.grammar), { maxNodes: cap });
    const tree = expectTreeWithin(warn, tokens.records, cap);
    expect(tree.c).toHaveLength(1 + PROBLEMS);
    expectCapped(tokens.issues, 'warning', stopAt(PROBLEMS + 2, text.lastIndexOf('LIN')));
  });
});

describe('JSON codec (WP-115)', () => {
  const warn = acmeGrammar((doc) => ({
    ...doc,
    syntax: { ...doc.syntax, strictness: { ...doc.syntax?.strictness, unknownRecord: 'warn' } },
  }));
  const unknown = (n: number) => range(n).map((i) => `"x${i}":1`);

  it('REQ-GRM-004 Q-183 AC1 json grammar mode keeps 1000 issues and one summary', () => {
    // 1,499 unknown members (warnings), then a known field holding an object (an error).
    const header = [...unknown(PROBLEMS - 1), '"orderNumber":{}'].join(',');
    const input = `{"header":{${header}},"lines":[{"lineNumber":1,"item":"W","quantity":4}]}`;
    const result = jsonCodec.tokenize(utf8(input), grammarOf(warn));
    expect(result.records).toHaveLength(2);
    expectCapped(result.issues, 'error');
    const quiet = jsonCodec.tokenize(
      utf8(`{"header":{${unknown(PROBLEMS).join(',')}},"lines":[]}`),
      grammarOf(warn),
    );
    expectCapped(quiet.issues, 'warning');
  });

  it('REQ-GRM-004 Q-183 AC1 json reader and grammar issues share one cap', () => {
    // 1,000 repeated names from the reader, then 500 unknown members from the tokenizer.
    const repeated = range(MAX_CODEC_ISSUES + 1).map(() => '"orderNumber":"1"');
    const input = `{"header":{${[...repeated, ...unknown(SUPPRESSED).map((m) => m.replace('"x', '"y'))].join(',')}}}`;
    const result = jsonCodec.tokenize(utf8(input), grammarOf(warn));
    expect(result.issues.slice(0, MAX_CODEC_ISSUES).every((i) => i.code === 'PARSE_SYNTAX')).toBe(
      true,
    );
    expectCapped(result.issues, 'warning');
  });

  it('REQ-GRM-004 Q-183 AC1 json schemaless keeps 1000 issues and one summary', () => {
    const input = `{${range(PROBLEMS + 1)
      .map(() => '"a":1')
      .join(',')}}`;
    const result = parseJsonSchemaless(utf8(input));
    expect(result.tree.f).toEqual({ a: '1', '#types': { a: 'number' } });
    expectCapped(result.issues, 'error');
  });

  it('REQ-GRM-004 Q-183 json invalid input after 1000 issues keeps the stopping issue', () => {
    const input = `{${range(PROBLEMS + 1)
      .map(() => '"a":1')
      .join(',')}`;
    const result = parseJsonSchemaless(utf8(input));
    expectCapped(result.issues, 'error', { code: 'PARSE_SYNTAX' });
    expect(result.issues[MAX_CODEC_ISSUES]?.message).toContain('Invalid JSON');
  });

  it('REQ-GRM-004 REQ-CON-003 Q-183 json grammar mode stops before the tree passes the cap', () => {
    const lines = range(5).map((n) => `{"lineNumber":${n},"item":"W","quantity":4,"z":1}`);
    const input = `{"header":{"orderNumber":"PO-1"},"lines":[${lines.join(',')}]}`;
    const log = new IssueLog();
    const read = readJson(utf8(input), log);
    // Root and header, then a lines group and a line per item: the fourth item passes 8.
    const tokenizer = new GrammarTokenizer(acmeDoc, log, 8);
    if (read.value !== undefined) tokenizer.root(read.value);
    expect(tokenizer.records).toHaveLength(4);
    // The unknown member of each item up to the one that passes, then the stop; nothing after.
    expect(tokenizer.issues.map((i) => i.field ?? i.code)).toEqual([
      'z',
      'z',
      'z',
      'z',
      'PARSE_STRUCTURE',
    ]);
    expect(tokenizer.issues[4]).toMatchObject(stopAt(1, input.indexOf('{"lineNumber":3')));
    expectTreeWithin(acmeGrammar(), tokenizer.records, 8);
  });
});

describe('streaming codec node bounds (WP-115 AC4)', () => {
  it('REQ-GRM-004 REQ-CON-003 Q-122 AC4 fixed stops before the tree passes the node cap', () => {
    const hdr = `HDR${'PO-1'.padEnd(10)}20261221${''.padEnd(35)}${''.padEnd(35)} `;
    const lin = (n: number) => `LIN${String(n).padStart(6, '0')}${'X'.padEnd(12)}000000001`;
    const text = `${[hdr, ...range(6).map(lin)].join('\n')}\n`;
    const tokens = tokenizeFixed(latin1(text), fixedLayout(fixedGrammar().grammar), {
      maxNodes: 8,
    });
    expectTreeWithin(fixedGrammar(), tokens.records, 8);
    expect(tokens.issues).toEqual([expect.objectContaining(stopAt(5, text.indexOf('LIN000003')))]);
  });

  it('REQ-GRM-004 REQ-CON-003 Q-122 AC4 xml stops before the tree passes the node cap', () => {
    const ns = xmlDoc.syntax?.namespaces?.acme;
    const line = (n: number) =>
      `<acme:Line number="${n}"><acme:Item>W</acme:Item><acme:Quantity>1</acme:Quantity><z/></acme:Line>\n`;
    const input = `<acme:Order xmlns:acme="${ns}">\n<acme:Header id="1"><acme:Date>2026-12-21</acme:Date></acme:Header>\n${range(5).map(line).join('')}</acme:Order>`;
    // Root and Header, then a Lines group and a Line per item: the third Line passes 6.
    const tokenizer = tokenizeXml(utf8(input), xmlDoc, 64, { maxNodes: 6 });
    expect(tokenizer.failed).toBe(false);
    expect(tokenizer.records).toHaveLength(3);
    const stops = tokenizer.issues.filter((i) => i.field === undefined);
    expect(stops).toEqual([
      expect.objectContaining(stopAt(5, input.indexOf('<acme:Line number="2"'))),
    ]);
    // The unknown field of each line up to the one that passes, then the stop; nothing after.
    expect(tokenizer.issues).toHaveLength(4);
    expectTreeWithin(xmlGrammar(), tokenizer.records, 6);
    // The default bound is the tree contract cap: a small document is read whole.
    const whole = xmlCodec.tokenize(utf8(input), grammarOf(xmlGrammar()));
    expect(whole.records).toHaveLength(6);
  });

  it('REQ-GRM-004 REQ-CON-003 Q-122 AC4 x12 stops before the tree passes the node cap', () => {
    const text = demoInterchange([[1, 2, 3]]);
    const all = [...tokenizeX12(utf8(text), demoDoc).records];
    const full = countNodes(buildTree(demoGrammar(), all).tree);
    // One node short of the whole tree: the bound stops at or before the last record.
    const result = tokenizeX12(utf8(text), demoDoc, { maxNodes: full - 1 });
    const records = [...result.records];
    expect(records.length).toBeLessThan(all.length);
    const stop = all[records.length];
    expect(result.issues).toEqual([
      expect.objectContaining(stopAt(stop?.segment ?? -1, stop?.offset ?? -1)),
    ]);
    expectTreeWithin(demoGrammar(), records, full - 1);
  });

  it('REQ-GRM-004 REQ-CON-003 Q-122 AC4 edifact stops before the tree passes the node cap', () => {
    // Order lines nested 40 groups deep: the record limit is MAX_TREE_NODES over 41, about 24,000
    // records, so the test runs at the real cap without tokenizing about 500,000 segments.
    const nest = (depth: number): StructureNode =>
      depth === 0
        ? { group: 'SG25', max: 200000, children: [{ record: 'LIN', min: 1 }] }
        : { group: `SGX${depth}`, children: [nest(depth - 1)] };
    const grammar = ordersGrammar({ structure: [{ record: 'UNH', min: 1 }, nest(39)] });
    const max = EDIFACT_LIMITS.maxRecords(grammar);
    expect(max).toBe(Math.floor((MAX_TREE_NODES - 1) / 41));
    const input = latin1(`UNH+1+ORDERS'${"FTX'".repeat(max + 1)}`);
    const result = edifactCodec.tokenize(input, grammar);
    const records = [...result.records];
    expect(records).toHaveLength(max);
    const stops = result.issues.filter((i) => i.code === 'PARSE_STRUCTURE' && !i.kind);
    expect(stops).toEqual([
      // UNH is a record too, so the FTX before last passes the cap.
      expect.objectContaining(stopAt(max + 1, "UNH+1+ORDERS'".length + 4 * (max - 1))),
    ]);
    expectTreeWithin(grammar, records, MAX_TREE_NODES);
  });
});

describe('writers (WP-115 AC5)', () => {
  /** Writes `tree` and expects 1,000 issues and one summary of the other 500. */
  function expectWriterCapped(codec: EditypeCodec, grammar: EffectiveGrammar, tree: Node): void {
    const written = codec.write(tree, grammarOf(grammar));
    expectCapped(written.issues, 'error');
  }
  const keys = (make: (i: number) => [string, string]) =>
    Object.fromEntries(range(PROBLEMS).map(make));
  const unknownKeys = keys((i) => [`bogus${i}`, 'x']);

  it('REQ-GRM-004 Q-183 AC5 csv writer keeps 1000 issues and one summary', () => {
    expectWriterCapped(csvCodec, csvOrderGrammar(), {
      rec: 'acme_order_v1',
      f: {},
      c: [{ rec: 'HDR', f: unknownKeys }],
    });
  });

  it('REQ-GRM-004 Q-183 AC5 fixed writer keeps 1000 issues and one summary', () => {
    expectWriterCapped(fixedCodec, fixedGrammar(), {
      rec: 'acme_order_v1',
      f: {},
      c: [{ rec: 'HDR', f: unknownKeys }],
    });
  });

  it('REQ-GRM-004 Q-183 AC5 json writer keeps 1000 issues and one summary', () => {
    const lines = range(PROBLEMS).map((i) => ({
      rec: 'lines',
      f: {},
      c: [{ rec: 'line', f: { lineNumber: `n${i}` } }],
    }));
    expectWriterCapped(jsonCodec, acmeGrammar(), { rec: 'acme_order_v1', f: {}, c: lines });
  });

  it('REQ-GRM-004 Q-183 AC5 xml writer keeps 1000 issues and one summary', () => {
    expectWriterCapped(xmlCodec, xmlGrammar(), {
      rec: 'acme:Order',
      f: {},
      c: [{ rec: 'acme:Header', f: keys((i) => [`bad name ${i}`, 'x']) }],
    });
  });

  it('REQ-GRM-004 Q-183 AC5 x12 writer keeps 1000 issues and one summary', () => {
    const segments = range(PROBLEMS).map((i) => ({ rec: 'ZTT', f: { ZTT01: `${i}*` } }));
    expectWriterCapped(x12Codec, demoGrammar(), { rec: 'ZZ_DEMO_ORDER', f: {}, c: segments });
  });

  it('REQ-GRM-004 Q-183 AC5 edifact writer keeps 1000 issues and one summary', () => {
    expectWriterCapped(edifactCodec, ordersGrammar(), {
      rec: 'ORDERS_D96A',
      f: {},
      c: [{ rec: 'BGM', f: unknownKeys }],
    });
  });
});
