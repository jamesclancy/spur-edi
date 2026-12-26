// WP-704: the SAP IDoc flat file codec (section 9 "SAP IDoc (flat file)", Q-742, Q-826).
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { idocLayout } from '../src/codecs/idoc/layout.ts';
import {
  createCodecRegistry,
  FIXED_LINE_FIELD,
  idocCodec,
  type Node,
  parseDocument,
  scanIdoc,
  serializeDocument,
  tokenizeIdoc,
} from '../src/index.ts';
import { control, data, demoIdoc, head, idocDoc, idocGrammar, item } from './idoc-lines.ts';

const registry = createCodecRegistry();
const grammar = idocGrammar();
const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const text = (b: Uint8Array): string => Buffer.from(b).toString('utf8');
const errors = (issues: readonly { severity: string }[]) =>
  issues.filter((i) => i.severity === 'error');

const DEMO_TREE: Node = {
  rec: 'ZZDEMO01',
  f: {},
  c: [
    {
      rec: 'EDI_DC40',
      f: {
        DOCNUM: '42',
        RCVPOR: 'SAPDEMO',
        RCVPRT: 'LS',
        RCVPRN: 'DEMORCV',
        SNDPOR: 'SPURPORT',
        SNDPRT: 'LS',
        SNDPRN: 'DEMOSND',
        MESTYP: 'ZDEMO',
        IDOCTYP: 'ZZDEMO01',
      },
    },
    { rec: 'Z1HEAD', f: { ORDNO: 'DEMO-1', ORDDT: '20261221' } },
    {
      rec: 'LINES',
      f: {},
      c: [
        { rec: 'Z1ITEM', f: { LINENO: '1', ITEM: { CODE: 'ACME-42', UNIT: 'EA' }, QTY: '5' } },
        { rec: 'Z1NOTE', f: { TEXT: 'Handle with care' } },
      ],
    },
    {
      rec: 'LINES',
      f: {},
      c: [{ rec: 'Z1ITEM', f: { LINENO: '2', ITEM: { CODE: 'ACME-7', UNIT: 'KG' }, QTY: '1.5' } }],
    },
  ],
};

describe('IDoc codec: round trip (WP-704 AC1)', () => {
  it('REQ-GRM-014 idocCodec is registered by default', () => {
    expect(registry.get('idoc')).toBe(idocCodec);
  });

  it('REQ-GRM-006 AC1 canonical input parses to its tree and is written back byte-equal', () => {
    const input = demoIdoc();
    const parsed = parseDocument(bytes(input), grammar, { registry });
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(DEMO_TREE);
    const written = serializeDocument(parsed.tree, grammar, { registry });
    expect(written.issues).toEqual([]);
    expect(text(written.bytes)).toBe(input);
  });

  it('REQ-GRM-010 AC1 SEGNUM, PSGNUM and HLEVEL are computed from the tree, DOCNUM repeated', () => {
    const lines = text(idocCodec.write(DEMO_TREE, grammar).bytes).split('\n');
    // TABNAM, DOCNUM, SEGNUM, SEGNAM, PSGNUM and HLEVEL: columns 1 to 53.
    expect(lines.slice(1, 5).map((line) => line.slice(0, 53))).toEqual([
      'EDI_DD40     0000000000000042000001Z1HEAD    00000001',
      'EDI_DD40     0000000000000042000002Z1ITEM    00000001',
      'EDI_DD40     0000000000000042000003Z1NOTE    00000202',
      'EDI_DD40     0000000000000042000004Z1ITEM    00000001',
    ]);
    expect(lines.map((l) => l.length)).toEqual([464, 1055, 1055, 1055, 1055, 0]);
  });

  it('REQ-GRM-006 AC1 header numbers in the input are recomputed, not kept', () => {
    const odd = demoIdoc().replace(/^(EDI_DD40.{21})000003(Z1NOTE {4})000002/m, '$1000009$2000007');
    const parsed = parseDocument(bytes(odd), grammar, { registry });
    expect(parsed.issues).toEqual([]);
    expect(text(serializeDocument(parsed.tree, grammar, { registry }).bytes)).toBe(demoIdoc());
  });

  it('Q-845 CRLF line ends and data records cut short after their data are read', () => {
    const short = demoIdoc()
      .split('\n')
      .map((l) => l.trimEnd())
      .join('\r\n');
    const parsed = parseDocument(bytes(short), grammar, { registry });
    expect(parsed.issues).toEqual([]);
    expect(parsed.tree).toEqual(DEMO_TREE);
  });

  it('REQ-GRM-004 AC1 a data record with another DOCNUM than its control record is ENVELOPE_INVALID', () => {
    const input = demoIdoc().replace(
      /^(EDI_DD40.{5})0000000000000042(000002)/m,
      '$10000000000000043$2',
    );
    const { issues } = parseDocument(bytes(input), grammar, { registry });
    expect(issues).toMatchObject([{ code: 'ENVELOPE_INVALID', severity: 'error', segment: 3 }]);
  });

  it('REQ-GRM-004 a data record before any control record is ENVELOPE_INVALID', () => {
    const input = `${data('1', 1, 'Z1HEAD', 0, 1, head())}\n${demoIdoc('1')}`;
    const { issues } = parseDocument(bytes(input), grammar, { registry });
    expect(issues[0]).toMatchObject({ code: 'ENVELOPE_INVALID', segment: 1, offset: 0 });
  });

  it('REQ-GRM-004 data past the segment layout and an overlong line follow strictness.length', () => {
    const extra = demoIdoc().replace('Handle with care', `Handle with care${' '.repeat(30)}X`);
    expect(parseDocument(bytes(extra), grammar, { registry }).issues).toMatchObject([
      { code: 'PARSE_SYNTAX', severity: 'error', recordId: 'Z1NOTE', segment: 4 },
    ]);
    const warn = idocGrammar((doc) => ({
      ...doc,
      syntax: { ...doc.syntax, strictness: { ...doc.syntax?.strictness, length: 'warn' } },
    }));
    const long = demoIdoc().replace(/^(EDI_DC40.*)$/m, '$1XX');
    expect(parseDocument(bytes(long), warn, { registry }).issues).toMatchObject([
      { code: 'PARSE_SYNTAX', severity: 'warning', recordId: 'EDI_DC40', segment: 1 },
    ]);
  });

  it('REQ-GRM-010 the writer refuses values it cannot place, never truncating them', () => {
    const tree: Node = {
      rec: 'ZZDEMO01',
      f: {},
      c: [
        { rec: 'EDI_DC40', f: { DOCNUM: 'A1', SNDPRN: 'X'.repeat(11), MANDT: '100' } },
        { rec: 'Z1HEAD', f: { ORDNO: 'DEMO-1-TOO-LONG' } },
      ],
    };
    const { issues } = idocCodec.write(tree, grammar);
    expect(issues.map((i) => [i.code, i.field])).toEqual([
      ['SERIALIZE_INVALID', 'DOCNUM'],
      ['SERIALIZE_INVALID', 'SNDPRN'],
      ['SERIALIZE_INVALID', 'MANDT'],
      ['SERIALIZE_INVALID', 'ORDNO'],
    ]);
  });

  it('REQ-GRM-010 a data segment before any control record is SERIALIZE_INVALID', () => {
    const tree: Node = { rec: 'ZZDEMO01', f: {}, c: [{ rec: 'Z1HEAD', f: { ORDNO: 'X' } }] };
    expect(idocCodec.write(tree, grammar).issues).toMatchObject([
      { code: 'SERIALIZE_INVALID', recordId: 'Z1HEAD', nodePath: 'Z1HEAD[1]' },
    ]);
  });

  it('GRAMMAR_INVALID for a segment wider than SDATA', () => {
    const wide = structuredClone(idocDoc);
    const note = wide.records?.Z1NOTE?.fields?.[0];
    if (note !== undefined && 'length' in note) Object.assign(note, { length: 1001 });
    expect(() => idocLayout(wide)).toThrow(expect.objectContaining({ code: 'GRAMMAR_INVALID' }));
  });
});

describe('IDoc codec: envelope scan (WP-704 AC2)', () => {
  it('Q-742 AC2 one document per control record, the basic type as message type', () => {
    const input = demoIdoc('1') + demoIdoc('2', { cimtyp: 'ZEXT1' }) + demoIdoc('3');
    const found = scanIdoc(bytes(input));
    const size = demoIdoc('1').length;
    expect(found.map((i) => i.documents)).toEqual([
      [{ range: { start: 0, end: size }, messageType: 'ZZDEMO01', reference: '1' }],
      [{ range: { start: size, end: 2 * size }, messageType: 'ZZDEMO01_ZEXT1', reference: '2' }],
      [{ range: { start: 2 * size, end: 3 * size }, messageType: 'ZZDEMO01', reference: '3' }],
    ]);
    expect(found[1]?.header).toMatchObject({
      id: 'EDI_DC40',
      segment: 6,
      offset: size,
      fields: { SNDPRN: 'DEMOSND', SNDPRT: 'LS', RCVPRN: 'DEMORCV', CIMTYP: 'ZEXT1' },
    });
    expect(idocCodec.scanEnvelope?.(bytes(input))).toEqual(found);
  });

  it('Q-742 AC2 a file without a control record has no document', () => {
    expect(scanIdoc(bytes(`${data('1', 1, 'Z1HEAD', 0, 1, head())}\n`))).toEqual([]);
  });
});

describe('IDoc codec: unknown segments (WP-704 AC3)', () => {
  const unknown = demoIdoc().replace(
    /^(EDI_DD40.{27})Z1NOTE {4}(.{10})Handle with care/m,
    '$1Z9ODD     $2Some odd data   ',
  );

  it.each(['error', 'warn'] as const)(
    'REQ-GRM-004 AC3 a segment name the grammar lacks follows unknownRecord %s and round-trips',
    (unknownRecord) => {
      const g = idocGrammar((doc) => ({
        ...doc,
        syntax: { ...doc.syntax, strictness: { ...doc.syntax?.strictness, unknownRecord } },
      }));
      const parsed = parseDocument(bytes(unknown), g, { registry });
      expect(parsed.issues).toMatchObject([
        {
          code: 'PARSE_STRUCTURE',
          kind: 'record.unknown',
          severity: unknownRecord === 'warn' ? 'warning' : 'error',
          recordId: 'Z9ODD',
          segment: 4,
        },
      ]);
      const odd = parsed.tree.c?.[2]?.c?.[1];
      expect(odd).toEqual({ rec: 'Z9ODD', f: { [FIXED_LINE_FIELD]: 'Some odd data' } });
      expect(text(serializeDocument(parsed.tree, g, { registry }).bytes)).toBe(unknown);
    },
  );
});

/** `gc()` without `--expose-gc` (REQ-GRM-005 memory test). */
function collector(): () => void {
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

const live = (): number => {
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
};

describe('IDoc codec: streaming (WP-704 AC6)', () => {
  it('REQ-GRM-005 AC6 tokenizing a 20 MB file holds less than four times its size', () => {
    const gc = collector();
    const lines = [
      `${control({ docnum: '7' })}\n`,
      ...[1, 2, 3].map((n) => `${data('7', n, 'Z1ITEM', 0, 1, item(n, 'ACME-42', 'EA', '5'))}\n`),
    ].map((l) => Buffer.from(l, 'latin1'));
    const idoc = Buffer.concat(lines);
    const count = Math.ceil((20 * 1024 * 1024) / idoc.length);
    const input = new Uint8Array(idoc.length * count);
    for (let i = 0; i < count; i++) input.set(idoc, i * idoc.length);
    gc();
    const before = live();
    let added = 0;
    const sample = (): void => {
      gc();
      added = Math.max(added, live() - before);
    };
    const result = tokenizeIdoc(input, idocLayout(idocDoc));
    sample();
    let records = 0;
    for (const _ of result.records) {
      records++;
      if (records % 5_000 === 1) sample();
    }
    sample();
    expect(errors(result.issues)).toEqual([]);
    expect(records).toBe(4 * count);
    expect((input.length + added) / input.length).toBeLessThan(4);
  }, 120_000);
});

describe('IDoc codec: envelope scan memory (WP-704 review)', () => {
  /** 20 MB of `line` repeated. */
  const repeated = (line: string): Uint8Array => {
    const one = Buffer.from(line, 'latin1');
    const count = Math.floor((20 * 1024 * 1024) / one.length);
    const input = new Uint8Array(one.length * count);
    for (let i = 0; i < count; i++) input.set(one, i * one.length);
    return input;
  };

  it.each([
    ['bare 9-byte control records', 'EDI_DC40\n', 0],
    ['shortest control records that name a basic type', `${'EDI_DC40'.padEnd(423)}Z\n`, 1],
  ])(
    'REQ-GRM-005 scanEnvelope on 20 MB of %s keeps less than four times the file',
    (_, line, per) => {
      const gc = collector();
      const input = repeated(line);
      gc();
      const before = live();
      const found = scanIdoc(input);
      gc();
      const kept = live() - before;
      expect(found).toHaveLength(per * (input.length / line.length));
      expect((input.length + kept) / input.length).toBeLessThan(4);
    },
    120_000,
  );

  it('Q-845 a control record must name its TABNAM in full and reach IDOCTYP to start a document', () => {
    const idoc = demoIdoc('5');
    const bad = [
      idoc.replace('EDI_DC40  ', 'EDI_DC40XY'),
      idoc.replace(/^(EDI_DC40.*?)ZZDEMO01 *$/m, '$1'),
    ];
    for (const input of bad) expect(scanIdoc(bytes(input))).toEqual([]);
  });
});
