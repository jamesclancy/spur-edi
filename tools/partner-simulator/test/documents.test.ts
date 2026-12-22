import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ChaosConfig, loadPersona } from '../src/config.ts';
import {
  csvOrder,
  csvShapeProblems,
  FLATFILE_HEADER,
  invoicD96a,
  ordersD96a,
  x12Document,
} from '../src/documents.ts';
import {
  buildContrl,
  buildEdifact,
  CONTRL_REJECTED,
  DEFAULT_SEPARATORS,
  edifactShapeProblems,
  parseEdifact,
  sniffEdifact,
} from '../src/edifact.ts';
import { type FixturePersonas, sampleFiles, writeSampleFiles } from '../src/fixtures.ts';
import { SeededRandom } from '../src/random.ts';
import { buildX12, parseX12, sniffX12, x12ShapeProblems } from '../src/x12.ts';
import { tempDir } from './helpers.ts';

const personas = (): FixturePersonas => ({
  retailco: loadPersona('retailco') as FixturePersonas['retailco'],
  bigbox: loadPersona('bigbox') as FixturePersonas['bigbox'],
  flatfile: loadPersona('flatfile') as FixturePersonas['flatfile'],
  chaos: loadPersona('chaos') as FixturePersonas['chaos'],
});
const A = { id: 'PARTNER', qualifier: 'ZZ' };
const B = { id: 'SPUR', qualifier: 'ZZ' };
const FIXTURES = join(import.meta.dirname, '../fixtures');

function shapeProblems(shape: 'edifact' | 'x12' | 'csv', text: string): string[] {
  if (shape === 'edifact') return edifactShapeProblems(text);
  if (shape === 'x12') return x12ShapeProblems(text);
  return csvShapeProblems(text, FLATFILE_HEADER);
}

describe('sample documents (AC6)', () => {
  it('AC6 every generated sample validates against the shape its persona declares', () => {
    for (const seed of ['1', '2', 'abc', '1766300000000']) {
      for (const file of sampleFiles(personas(), seed)) {
        expect(shapeProblems(file.shape, file.text), `${file.persona} ${file.name}`).toEqual([]);
      }
    }
  });

  it('AC6 two runs with the same seed produce byte-identical files', async () => {
    const [a, b] = [await tempDir(), await tempDir()];
    const first = await writeSampleFiles(sampleFiles(personas(), '42'), a);
    const second = await writeSampleFiles(sampleFiles(personas(), '42'), b);
    expect(first.length).toBe(8);
    for (let i = 0; i < first.length; i += 1) {
      expect(await readFile(first[i] as string)).toEqual(await readFile(second[i] as string));
    }
    expect(sampleFiles(personas(), '43')).not.toEqual(sampleFiles(personas(), '42'));
  });

  it('AC6 the committed fixtures are the seed 1 samples, byte for byte', async () => {
    const samples = sampleFiles(personas(), '1');
    for (const f of samples) {
      const committed = await readFile(join(FIXTURES, f.persona, f.name), 'latin1');
      expect(committed, `${f.persona}/${f.name}`).toBe(f.text);
    }
    const committed = await readdir(FIXTURES, { recursive: true, withFileTypes: true });
    const committedCount = committed.filter((e) => e.isFile()).length;
    expect(committedCount).toBe(samples.length);
  });

  it('AC6 the Chaos samples carry non-default separators and one reused control reference', () => {
    const chaos = sampleFiles(personas(), '1').filter((f) => f.persona === 'chaos');
    const separators = parseEdifact(chaos[0]?.text ?? '');
    expect(separators?.separators).toEqual(personas().chaos.faults.separators);
    const reused = chaos.filter((f) => f.name.startsWith('chaos-reused'));
    expect(reused).toHaveLength(2);
    expect(sniffEdifact(reused[0]?.text ?? '')?.ref).toBe(sniffEdifact(reused[1]?.text ?? '')?.ref);
    expect(reused[0]?.text).not.toBe(reused[1]?.text);
  });
});

describe('EDIFACT envelope', () => {
  it('AC6 escapes service characters with the release character and reads them back', () => {
    const text = buildEdifact({
      sender: ['A+B', 'ZZ'],
      recipient: ['C:D', 'ZZ'],
      prepared: ['261221', '1000'],
      ref: '7',
      messages: [{ ref: '1', type: ['ORDERS', 'D', '96A', 'UN'], body: [['FTX', "it's ?"]] }],
    });
    expect(text).toContain('A?+B:ZZ+C?:D:ZZ');
    expect(text).toContain("FTX+it?'s ??'");
    expect(edifactShapeProblems(text)).toEqual([]);
    expect(sniffEdifact(text)).toMatchObject({ sender: 'A+B', recipient: 'C:D', ref: '7' });
  });

  it('AC6 reports broken counts and references by symptom', () => {
    const good = ordersD96a(new SeededRandom('x'), A, B).text;
    const ref = sniffEdifact(good)?.ref ?? '';
    expect(edifactShapeProblems(good.replace(/UNT\+\d+/, 'UNT+99'))).toEqual([
      'UNT segment count is wrong',
    ]);
    expect(edifactShapeProblems(good.replace(`UNZ+1+${ref}`, 'UNZ+2+0'))).toEqual([
      'UNZ reference differs from UNB',
      'UNZ message count is wrong',
    ]);
    expect(edifactShapeProblems(good.replace('UNT+', 'XXX+'))).toContain('message without UNT');
    expect(edifactShapeProblems(good.slice(0, good.indexOf('UNZ')))).toEqual([
      'missing UNZ trailer',
    ]);
    expect(edifactShapeProblems('hello')).toEqual(['not an EDIFACT interchange']);
    expect(edifactShapeProblems('UNA:+')).toEqual(['not an EDIFACT interchange']);
    const twoUnh = good.replace('UNH+1+', "UNH+1+ORDERS:D:96A:UN'UNH+1+");
    expect(edifactShapeProblems(twoUnh)).toContain('UNH inside an open message');
    const stray = good.replace(`UNZ+`, "UNT+2+1'FTX+x'UNZ+");
    expect(edifactShapeProblems(stray)).toEqual(['UNT without UNH', 'segment outside a message']);
    const wrongRef = good.replace(/UNT\+(\d+)\+1/, 'UNT+$1+2');
    expect(edifactShapeProblems(wrongRef)).toEqual(['UNT reference differs from UNH']);
    const empty = buildEdifact({
      sender: ['A'],
      recipient: ['B'],
      prepared: ['1', '2'],
      ref: '1',
      messages: [],
    });
    expect(edifactShapeProblems(empty)).toEqual(['no messages']);
  });

  it('AC6 reads a file without UNA with the default separators, and tolerates line breaks', () => {
    const text = buildEdifact({
      una: false,
      sender: ['A'],
      recipient: ['B'],
      prepared: ['261221', '1000'],
      ref: '9',
      messages: [{ ref: '1', type: ['INVOIC', 'D', '96A', 'UN'], body: [['BGM', '380']] }],
    });
    expect(text.startsWith('UNB')).toBe(true);
    const parsed = parseEdifact(`\uFEFF${text.replaceAll("'", "'\r\n")}`);
    expect(parsed?.hasUna).toBe(false);
    expect(parsed?.separators).toEqual(DEFAULT_SEPARATORS);
    expect(parsed?.segments.map((s) => s.tag)).toEqual(['UNB', 'UNH', 'BGM', 'UNT', 'UNZ']);
  });

  it('AC2 builds a CONTRL that names the interchange and its action', () => {
    const contrl = buildContrl({
      from: ['SPUR', 'ZZ'],
      to: ['RETAILCO', 'ZZ'],
      prepared: ['261221', '1000'],
      ref: '55',
      acknowledged: { ref: '123', sender: ['RETAILCO', 'ZZ'], recipient: ['SPUR', 'ZZ'] },
      action: CONTRL_REJECTED,
    });
    expect(edifactShapeProblems(contrl)).toEqual([]);
    expect(sniffEdifact(contrl)).toMatchObject({
      messageTypes: ['CONTRL'],
      acknowledgements: [{ ref: '123', action: '4' }],
    });
    expect(sniffEdifact('nope')).toBeUndefined();
    expect(edifactShapeProblems(invoicD96a(new SeededRandom(1), B, A).text)).toEqual([]);
  });
});

describe('X12 envelope', () => {
  it('AC6 builds a 106-character ISA and reads delimiters from it', () => {
    const doc = x12Document(new SeededRandom('s'), '850', A, B, { control: '42' });
    expect(doc.text.indexOf('~')).toBe(105);
    expect(parseX12(doc.text)?.delimiters).toEqual({ element: '*', component: '>', segment: '~' });
    expect(sniffX12(doc.text)).toMatchObject({
      control: '000000042',
      sender: 'PARTNER',
      receiver: 'SPUR',
      groups: [
        {
          functionalId: 'PO',
          control: doc.groupControl,
          sets: [{ type: '850', control: doc.setControl }],
        },
      ],
    });
    expect(x12ShapeProblems(doc.text)).toEqual([]);
  });

  it('AC3 AC6 reports wrong control numbers and counts by symptom', () => {
    const doc = x12Document(new SeededRandom('t'), '855', A, B, { control: '7' });
    const iea = doc.text.replace('IEA*1*000000007', 'IEA*1*000000008');
    expect(x12ShapeProblems(iea)).toEqual(['IEA control number differs from ISA']);
    const ge = doc.text.replace(`GE*1*${doc.groupControl}`, 'GE*2*0');
    expect(x12ShapeProblems(ge)).toEqual([
      'GE control number differs from GS',
      'GE transaction count is wrong',
    ]);
    const se = doc.text.replace(/SE\*(\d+)\*\d+/, 'SE*99*9999');
    expect(x12ShapeProblems(se)).toEqual([
      'SE control number differs from ST',
      'SE segment count is wrong',
    ]);
    expect(x12ShapeProblems(doc.text.slice(0, doc.text.indexOf('IEA')))).toEqual([
      'missing IEA trailer',
    ]);
    expect(x12ShapeProblems('ISA*short')).toEqual(['not an X12 interchange']);
    expect(x12ShapeProblems(doc.text.replace('IEA*1', 'IEA*2'))).toEqual([
      'IEA group count is wrong',
    ]);
    expect(x12ShapeProblems(doc.text.replace(/GS\*[^~]*~/, ''))).toEqual(
      expect.arrayContaining(['ST outside a functional group', 'GE without GS']),
    );
    expect(x12ShapeProblems(doc.text.replace(/ST\*[^~]*~/, ''))).toContain('SE without ST');
    expect(x12ShapeProblems(doc.text.replace(/SE\*[^~]*~/, ''))).toContain(
      'unclosed group or transaction set',
    );
    expect(x12ShapeProblems(doc.text.replace('*00*', '*00*X*'))).toContain(
      'ISA does not have 16 elements',
    );
    expect(sniffX12('GS*x')).toBeUndefined();
  });

  it('AC3 a 997 names the group and set it acknowledges', () => {
    const ack = { functionalId: 'PO', groupControl: '77', setType: '850', setControl: '0001' };
    const doc = x12Document(new SeededRandom('u'), '997', B, A, { ack });
    expect(sniffX12(doc.text)?.acknowledgements).toEqual([
      { functionalId: 'PO', groupControl: '77', sets: ['0001'], status: 'A' },
    ]);
    for (const type of ['850', '855', '856', '810', '997']) {
      expect(x12ShapeProblems(x12Document(new SeededRandom(type), type, A, B).text)).toEqual([]);
    }
    const custom = buildX12({
      delimiters: { element: '|', component: '^', segment: '\n' },
      sender: A,
      receiver: B,
      date: '261221',
      time: '1000',
      control: '1',
      groupControl: '1',
      usage: 'T',
      transactions: [{ type: '999', control: '1', body: [] }],
    });
    expect(sniffX12(custom)?.groups[0]?.functionalId).toBe('ZZ');
    expect(x12ShapeProblems(custom)).toEqual([]);
  });
});

describe('CSV orders', () => {
  it('AC6 writes the declared header and rows of the same width', () => {
    const doc = csvOrder(new SeededRandom('c'), A);
    expect(doc.text.split('\r\n')[0]).toBe(FLATFILE_HEADER.join(','));
    expect(csvShapeProblems(doc.text, FLATFILE_HEADER)).toEqual([]);
    expect(csvShapeProblems('a,b\r\n', FLATFILE_HEADER)).toEqual([
      'CSV header differs from the declared header',
      'CSV has no data rows',
    ]);
    expect(csvShapeProblems(`${FLATFILE_HEADER.join(',')}\n1,2\n`, FLATFILE_HEADER)).toEqual([
      'CSV row has the wrong column count',
    ]);
    const odd = csvOrder(new SeededRandom('c'), A, ['order_number', 'unknown_column']);
    expect(odd.text.split('\r\n')[1]?.endsWith(',')).toBe(true);
  });

  it('AC6 the seeded random source is deterministic and in range', () => {
    const a = new SeededRandom(5);
    const b = new SeededRandom('5');
    const seq = Array.from({ length: 50 }, () => a.int(3, 7));
    expect(seq).toEqual(Array.from({ length: 50 }, () => b.int(3, 7)));
    expect(seq.every((n) => n >= 3 && n <= 7)).toBe(true);
    expect(a.digits(12)).toMatch(/^[1-9]\d{11}$/);
    expect(new SeededRandom(5).fork('x').uint32()).not.toBe(new SeededRandom(5).fork('y').uint32());
    expect(() => a.pick([])).toThrow(RangeError);
    expect(['p', 'q']).toContain(a.pick(['p', 'q']));
  });
});

describe('generators (AC6)', () => {
  const generators: Record<string, (rng: SeededRandom) => string> = {
    ordersD96a: (rng) => ordersD96a(rng, A, B).text,
    invoicD96a: (rng) => invoicD96a(rng, B, A).text,
    ...Object.fromEntries(
      ['850', '855', '856', '810', '997'].map((type) => [
        `x12Document ${type}`,
        (rng: SeededRandom) => x12Document(rng, type, A, B).text,
      ]),
    ),
    csvOrder: (rng) => csvOrder(rng, A).text,
  };

  it('AC6 every generator gives byte-identical text for one seed and other text for another', () => {
    for (const [name, generate] of Object.entries(generators)) {
      for (const seed of ['1', 'abc', 1766300000000]) {
        const first = generate(new SeededRandom(seed));
        expect(generate(new SeededRandom(seed)), `${name} seed ${seed}`).toBe(first);
        expect(generate(new SeededRandom(`${seed}-other`)), `${name} seed ${seed}`).not.toBe(first);
      }
    }
  });

  it("AC6 an ORDERS file with the Chaos persona's non-default separators passes the shape check", () => {
    const { separators } = (loadPersona('chaos') as ChaosConfig).faults;
    for (const seed of ['1', '2', 'abc']) {
      const { text } = ordersD96a(new SeededRandom(seed), A, B, { separators, lines: 2 });
      expect(edifactShapeProblems(text)).toEqual([]);
      const { component, element, decimal, release, segment } = separators;
      expect(text.startsWith(`UNA${component}${element}${decimal}${release} ${segment}`)).toBe(
        true,
      );
      expect(parseEdifact(text)?.separators).toEqual(separators);
      const pri = parseEdifact(text)?.segments.filter((s) => s.tag === 'PRI') ?? [];
      expect(pri).toHaveLength(2);
      for (const seg of pri) {
        expect(seg.elements[0]?.[0]).toBe('AAA');
        expect(seg.elements[0]?.[1]).toMatch(/^\d+,\d{2}$/);
      }
    }
  });
});
