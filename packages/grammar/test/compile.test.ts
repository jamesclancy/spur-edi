import { SpurError } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  checksumGrammar,
  compileGrammar,
  FORMAT_MAX_DEPTH,
  FORMAT_MAX_LENGTH,
  FORMAT_MAX_OPTIONAL_PARTS,
  GrammarCache,
  type GrammarDocument,
  grammarCache,
  grammarSource,
  isValidFormat,
  loadGrammar,
  parseGrammar,
  type ResolvedGrammar,
  resolveGrammar,
  sha256Hex,
} from '../src/index.ts';
import { sampleFiles } from './load.ts';

const samples = Object.entries(sampleFiles).map(([path, text]) =>
  parseGrammar(text, path.endsWith('.json') ? 'json' : 'yaml'),
);

const resolvedOf = (grammar: GrammarDocument): ResolvedGrammar => ({
  grammar,
  layers: [],
  provenance: new Map(),
});

const dtGrammar = (format: string): GrammarDocument => ({
  grammar: 1,
  editype: 'csv',
  messageType: 'DATES',
  version: 1,
  syntax: { delimiter: ',' },
  structure: [{ record: 'REC', min: 1 }],
  records: {
    REC: {
      fields: [
        { id: 'when', type: 'DT', format },
        { id: 'C', composite: [{ id: 'at', type: 'TM', format: 'HHmmSS' }] },
      ],
    },
  },
});

describe('format token language (AC9)', () => {
  it('Q-034 a DT field with format CCYYMMDD compiles', () => {
    expect(() => compileGrammar(resolvedOf(dtGrammar('CCYYMMDD')))).not.toThrow();
  });

  it('Q-034 format YYYY-QQ fails with GRAMMAR_INVALID naming the field', () => {
    let error: unknown;
    try {
      compileGrammar(resolvedOf(dtGrammar('YYYY-QQ')));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SpurError);
    expect(error).toMatchObject({ code: 'GRAMMAR_INVALID' });
    expect((error as SpurError).message).toContain('REC/when');
    expect((error as SpurError).details).toEqual({
      issues: [
        {
          path: '/records/REC/fields/0/format',
          keyword: 'format',
          message:
            'field REC/when has format "YYYY-QQ" outside CCYY, YY, MM, DD, HH, mm, SS, dd, [optional parts] and literals',
        },
      ],
    });
  });

  it('Q-034 sub-field formats are checked', () => {
    const doc = dtGrammar('CCYY');
    const sub = doc.records?.REC?.fields?.[1]?.composite?.[0];
    if (sub) sub.format = 'Q';
    expect(() => compileGrammar(resolvedOf(doc))).toThrow(/REC\/C\.at/);
  });

  it.each([
    ['CCYYMMDD', true],
    ['YYMMDD', true],
    ['CCYY-MM-DD', true],
    ['HH:mm:SS', true],
    ['DD.MM.CCYY HH:mm', true],
    ['YYYY', false],
    ['CCYYQQ', false],
    ['hh', false],
    ['MMM', false],
  ])('Q-034 isValidFormat(%s) is %s', (format, valid) => {
    expect(isValidFormat(format)).toBe(valid);
  });

  it.each([
    ['HHmm[SS[dd]]', true],
    ['HHmm[SS]', true],
    ['HH[:mm]', true],
    ['dd', true],
    ['HHmm[', false],
    ['HHmm]', false],
    ['HH]mm[', false],
    ['HHmm[]', false],
    ['HH[mm', false],
    ['HHmm[SS][SS]', false],
    ['HHmm[SS[dd]]dd', false],
  ])('Q-223 isValidFormat(%s) with optional parts and hundredths is %s', (format, valid) => {
    expect(isValidFormat(format)).toBe(valid);
  });

  it.each([
    ['HH' + '-'.repeat(FORMAT_MAX_LENGTH - 2), true],
    ['HH' + '-'.repeat(FORMAT_MAX_LENGTH - 1), false],
    ['CCYY[MM][DD][HH][mm]', true],
    ['CCYY[MM][DD][HH][mm][SS]', false],
    ['HH[mm[SS]]', true],
    ['HH[mm[SS[dd]]]', false],
    ['HHmm[:]', false],
    [`HHmm${'[:]'.repeat(22)}`, false],
    ['HH[:[mm]]', true],
  ])('Q-223 the loader limits format %s: accepted is %s', (format, valid) => {
    expect(isValidFormat(format)).toBe(valid);
  });

  it.each([
    ['HH' + '-'.repeat(FORMAT_MAX_LENGTH - 1), `is longer than ${FORMAT_MAX_LENGTH} characters`],
    ['CCYY[MM][DD][HH][mm][SS]', `has more than ${FORMAT_MAX_OPTIONAL_PARTS} optional parts`],
    ['HH[mm[SS[dd]]]', `nests optional parts deeper than ${FORMAT_MAX_DEPTH}`],
    ['HHmm[:]', 'has an optional part without a token'],
  ])('Q-223 format %s over a limit fails with GRAMMAR_INVALID: %s', (format, text) => {
    expect(() => compileGrammar(resolvedOf(dtGrammar(format)))).toThrow(SpurError);
    try {
      compileGrammar(resolvedOf(dtGrammar(format)));
    } catch (e) {
      expect(e).toMatchObject({ code: 'GRAMMAR_INVALID' });
      expect((e as SpurError).details).toEqual({
        issues: [
          {
            path: '/records/REC/fields/0/format',
            keyword: 'format',
            message: `field REC/when has format "${format}" that ${text}`,
          },
        ],
      });
    }
  });

  it('Q-223 a TM field with format HHmm[SS[dd]] compiles', () => {
    expect(() => compileGrammar(resolvedOf(dtGrammar('HHmm[SS[dd]]')))).not.toThrow();
  });
});

describe('compileGrammar (AC4)', () => {
  it('REQ-GRM-003 every sample in grammar-packs compiles', () => {
    expect(samples.length).toBeGreaterThanOrEqual(6);
    for (const doc of samples) {
      const ref = { editype: doc.editype, messageType: doc.messageType };
      const compiled = compileGrammar(resolveGrammar(ref, grammarSource([doc])));
      expect(compiled.structure.positions.length).toBeGreaterThan(0);
      expect(compiled.checksum).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('REQ-GRM-003 builds positions with defaults, group triggers and a trigger index', () => {
    const doc: GrammarDocument = {
      grammar: 1,
      editype: 'edifact',
      messageType: 'T',
      version: 1,
      syntax: { strictness: { unknownRecord: 'warn' } },
      structure: [
        { record: 'A', min: 1 },
        {
          group: 'G',
          max: 3,
          children: [{ group: 'H', children: [{ record: 'B' }] }, { record: 'C' }],
        },
        { record: 'B', max: 2 },
      ],
      records: { A: { fields: [] }, B: { fields: [] }, C: { fields: [] } },
    };
    const compiled = compileGrammar(resolvedOf(doc));
    const [a, g, b] = compiled.structure.positions;
    expect(a).toEqual({ kind: 'record', id: 'A', min: 1, max: 1, trigger: 'A' });
    expect(g).toMatchObject({ kind: 'group', id: 'G', min: 0, max: 3, trigger: 'B' });
    expect(b).toMatchObject({ trigger: 'B', max: 2 });
    expect(compiled.structure.byTrigger.get('B')).toEqual([1, 2]);
    expect([...compiled.structureRecords].sort()).toEqual(['A', 'B', 'C']);
    expect(compiled.unknownRecord).toBe('warn');
    expect(compiled.records.get('A')).toEqual({ fields: [] });
  });

  it('REQ-GRM-004 unknownRecord defaults to error', () => {
    expect(compileGrammar(resolvedOf(dtGrammar('CCYY'))).unknownRecord).toBe('error');
  });
});

describe('checksum and cache (AC4)', () => {
  const base = samples.find((d) => d.messageType === 'ORDERS_D96A') as GrammarDocument;
  const partner = (title: string): GrammarDocument => ({
    grammar: 1,
    editype: 'edifact',
    messageType: 'ORDERS_ACME',
    version: 1,
    extends: 'edifact/ORDERS_D96A@1',
    title,
  });

  it('REQ-GRM-003 compiling the same effective grammar twice compiles once', () => {
    const compile = vi.fn(compileGrammar);
    const cache = new GrammarCache({ compile });
    const source = grammarSource([base, partner('ACME')]);
    const first = loadGrammar('edifact/ORDERS_ACME@1', source, cache);
    const second = loadGrammar('edifact/ORDERS_ACME@1', source, cache);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(second.compiled).toBe(first.compiled);
    expect(cache.size).toBe(1);
  });

  it('REQ-GRM-003 a changed overlay yields a new checksum and a new compile', () => {
    const compile = vi.fn(compileGrammar);
    const cache = new GrammarCache({ compile });
    const one = loadGrammar('edifact/ORDERS_ACME@1', grammarSource([base, partner('A')]), cache);
    const two = loadGrammar('edifact/ORDERS_ACME@1', grammarSource([base, partner('B')]), cache);
    expect(two.compiled.checksum).not.toBe(one.compiled.checksum);
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it('REQ-GRM-003 the cache is bounded and evicts the least recently used', () => {
    const compile = vi.fn(compileGrammar);
    const cache = new GrammarCache({ compile, limit: 2 });
    const [a, b, c] = ['CCYY', 'YY', 'MM'].map((f) => resolvedOf(dtGrammar(f))) as [
      ResolvedGrammar,
      ResolvedGrammar,
      ResolvedGrammar,
    ];
    cache.get(a);
    cache.get(b);
    cache.get(a);
    cache.get(c);
    expect(cache.size).toBe(2);
    cache.get(a);
    expect(compile).toHaveBeenCalledTimes(3);
    cache.get(b);
    expect(compile).toHaveBeenCalledTimes(4);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('REQ-GRM-003 loadGrammar uses the process-wide cache by default', () => {
    grammarCache.clear();
    loadGrammar('edifact/ORDERS_D96A', grammarSource([base]));
    expect(grammarCache.size).toBe(1);
  });

  it('REQ-GRM-003 the checksum ignores key order', () => {
    const doc = dtGrammar('CCYY');
    const reordered = Object.fromEntries(Object.entries(doc).reverse()) as GrammarDocument;
    expect(checksumGrammar(resolvedOf(reordered))).toBe(checksumGrammar(resolvedOf(doc)));
  });

  it('REQ-GRM-003 canonicalJson sorts keys and drops undefined members', () => {
    expect(canonicalJson({ b: [1, undefined, 'x'], a: { d: undefined, c: true } })).toBe(
      '{"a":{"c":true},"b":[1,null,"x"]}',
    );
  });

  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
    ['é€😀', 'df9226927fd572c1ee66eec85de1bb139497614899f36e4e90474cb71f6ef9d0'],
  ])('REQ-GRM-003 sha256Hex matches reference digests (%#)', (text, hex) => {
    expect(sha256Hex(text)).toBe(hex);
  });

  it('REQ-GRM-003 sha256Hex encodes a lone surrogate as U+FFFD', () => {
    expect(sha256Hex('\ud800')).toBe(sha256Hex('\ufffd'));
  });
});
