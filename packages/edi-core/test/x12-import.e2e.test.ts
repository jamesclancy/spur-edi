// End to end for the X12 definition importer (WP-114): an invented template imports to a grammar
// that the WP-109 codec parses and writes. Lives in edi-core because grammar must not import it
// (Q-035). Every segment id and value here is invented and fictional (REQ-GRM-012, ADR-012).
import { grammarSource, importX12Definition, loadGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  codeListLookup,
  createFieldValidator,
  parseDocument,
  serializeDocument,
  treeEquals,
  x12Codec,
} from '../src/index.ts';
import { isa } from './x12-interchange.ts';

const templates = import.meta.glob('../../test-fixtures/x12-templates/valid-*/input.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

function templateNamed(name: string): unknown {
  const entry = Object.entries(templates).find(([path]) => path.includes(`/${name}/`));
  if (entry === undefined) throw new Error(`no template fixture ${name}`);
  return JSON.parse(entry[1]) as unknown;
}

const registry = new CodecRegistry().register(x12Codec);
const enc = new TextEncoder();
const dec = new TextDecoder();

/** An interchange of one functional group holding `sets`, each a list of segments with ST/SE. */
function interchange(sets: string[][], version: '00401' | '00501'): string {
  const segments = [`GS*ZZ*DEMOAPP*PARTNERAPP*20261221*1200*1*X*${version}0`];
  for (const set of sets) segments.push(...set);
  segments.push(`GE*${sets.length}*1`, 'IEA*1*000000001');
  const header = version === '00401' ? isa({ version, isa11: 'U' }) : isa({ version });
  return header + segments.map((s) => `${s}~`).join('');
}

const ENVELOPE = new Set(['ISA', 'GS', 'ST', 'SE', 'GE', 'IEA']);

function load(name: string) {
  const { grammar, codeLists } = importX12Definition(templateNamed(name));
  const ref = `x12/${grammar.messageType}@${grammar.version}` as const;
  return { compiled: loadGrammar(ref, grammarSource([grammar])).compiled, codeLists };
}

/** Parse, write and parse again with the structure engine only: structure and envelope issues. */
function roundTrip(name: string, text: string) {
  const { compiled } = load(name);
  const parsed = parseDocument(enc.encode(text), compiled, { registry });
  const written = serializeDocument(parsed.tree, compiled, { registry });
  const again = parseDocument(written.bytes, compiled, { registry });
  return { parsed, written, again };
}

/**
 * WP-110 field issues in the imported body segments, with the imported code lists. Envelope
 * records are left out: they are the sample grammar's, whose ISA and GS values this suite's
 * interchanges do not all satisfy (a follow-up for the sample, outside WP-114).
 */
function bodyFieldIssues(name: string, text: string) {
  const { compiled, codeLists } = load(name);
  const validateFields = createFieldValidator({ codeLists: codeListLookup(codeLists) });
  const parsed = parseDocument(enc.encode(text), compiled, { registry, validateFields });
  return parsed.issues.filter((i) => i.recordId === undefined || !ENVELOPE.has(i.recordId));
}

describe('WP-114 AC9 imported grammars parse and round-trip through the X12 codec', () => {
  it('AC9 REQ-GRM-006 REQ-GRM-012 two transaction sets of the invented invoice set', () => {
    const text = interchange(
      [
        [
          'ST*ZZ4*0001',
          'ZIH*INV-1*20261221*1530*ZUD',
          'ZIL*1*G*1250*12345*2',
          'ZIL*2*S*500',
          'ZIS*1750*261231',
          'SE*6*0001',
        ],
        ['ST*ZZ4*0002', 'ZIH*INV-2*20261222**ZEU', 'ZIL*1*G*99', 'ZIS*99', 'SE*5*0002'],
      ],
      '00401',
    );
    const { parsed, written, again } = roundTrip('valid-code-lists', text);
    expect(parsed.issues).toEqual([]);
    expect(bodyFieldIssues('valid-code-lists', text)).toEqual([]);
    expect(written.issues).toEqual([]);
    expect(again.issues).toEqual([]);
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
    expect(dec.decode(written.bytes)).toBe(text);
    const sets = parsed.tree.c?.[1]?.c?.filter((n) => n.rec === 'TRANSACTION_SET') ?? [];
    expect(sets).toHaveLength(2);
  });

  it('AC9 REQ-GRM-006 REQ-GRM-012 two transaction sets of the invented shipment set with nested loops', () => {
    const text = interchange(
      [
        [
          'ST*ZZ3*0001',
          'ZHD*SHIP-1*SKU:BOX^BUY:CRATE',
          'ZPK*1*RED^BLUE',
          'ZIT*SKU:ACME-1*2',
          'ZRF*ZA*REF-1',
          'ZRF*ZB*REF-2',
          'ZIT*BUY:ACME-2*1.5',
          'ZPK*2',
          'ZIT*SKU:ACME-3*4',
          'ZTT*2',
          'SE*11*0001',
        ],
        ['ST*ZZ3*0002', 'ZHD*SHIP-2*SKU:BOX', 'ZPK*1', 'ZIT*SKU:X*1', 'ZTT*1', 'SE*6*0002'],
      ],
      '00501',
    );
    const { parsed, written, again } = roundTrip('valid-nested-loops', text);
    expect(parsed.issues).toEqual([]);
    expect(written.issues).toEqual([]);
    expect(again.issues).toEqual([]);
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
    expect(dec.decode(written.bytes)).toBe(text);
  });

  it('AC9 REQ-CL-002 a code outside the imported list is reported', () => {
    const text = interchange(
      [['ST*ZZ4*0001', 'ZIH*INV-1*20261221**ZXX', 'ZIL*1*G*1', 'ZIS*1', 'SE*5*0001']],
      '00401',
    );
    expect(bodyFieldIssues('valid-code-lists', text).map((i) => i.field)).toEqual(['ZIH04']);
  });
});
