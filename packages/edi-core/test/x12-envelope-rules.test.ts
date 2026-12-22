// WP-118: the X12 envelope field rules match what the X12 codec reads (Q-216). Real
// interchanges leave ISA02 and ISA04 blank and pad ISA06 and ISA08; the codec reads blank
// fixed-width values as absent and trims the padding. ISA10 is `HHmm` and GS05 `HHmm[SS[dd]]`
// in the Q-034 token language with the Q-223 optional parts. Checked with the x12 sample grammar
// and with a grammar the WP-114 importer builds, which carries the shipped envelope records.
// Every body segment is invented (REQ-GRM-012, ADR-012).
import {
  type EffectiveGrammar,
  grammarSource,
  importX12Definition,
  loadGrammar,
} from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  CodecRegistry,
  codeListLookup,
  createFieldValidator,
  type Issue,
  parseDocument,
  x12Codec,
} from '../src/index.ts';
import { demoGrammar } from './x12-grammar.ts';
import { demoInterchange } from './x12-interchange.ts';

const templates = import.meta.glob('../../test-fixtures/x12-templates/valid-minimal/input.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const registry = new CodecRegistry().register(x12Codec);
const enc = new TextEncoder();

function importedGrammar(): EffectiveGrammar {
  const { grammar } = importX12Definition(JSON.parse(Object.values(templates)[0] ?? '{}'));
  const ref = `x12/${grammar.messageType}@${grammar.version}` as const;
  return loadGrammar(ref, grammarSource([grammar])).compiled;
}

/** A canonical demo interchange (blank ISA02/ISA04, padded ISA06/ISA08) with new times. */
function interchange(isa10: string, gs05: string): string {
  return demoInterchange()
    .replace('*261221*1200*', `*261221*${isa10}*`)
    .replace('*20261221*1200*', `*20261221*${gs05}*`);
}

/** WP-110 field issues on the ISA and GS segments, the body left to its own grammar. */
function envelopeIssues(grammar: EffectiveGrammar, text: string): Issue[] {
  const validateFields = createFieldValidator({ codeLists: codeListLookup([]) });
  const parsed = parseDocument(enc.encode(text), grammar, { registry, validateFields });
  return parsed.issues.filter((i) => i.recordId === 'ISA' || i.recordId === 'GS');
}

const GRAMMARS: readonly [string, () => EffectiveGrammar][] = [
  ['the x12 sample grammar', () => demoGrammar()],
  ['an imported grammar', importedGrammar],
];

describe('WP-118 X12 envelope field rules (Q-216)', () => {
  for (const [name, grammar] of GRAMMARS) {
    it(`AC2 REQ-GRM-004 Q-216 blank ISA02 and ISA04, padded ISA06 and ISA08, ISA10 1253 and GS05 1253 validate in ${name}`, () => {
      const text = interchange('1253', '1253');
      expect(text).toContain('*00*          *00*          *ZZ*DEMOSENDER     *');
      expect(envelopeIssues(grammar(), text)).toEqual([]);
    });

    it(`AC2 REQ-GRM-004 Q-034 ISA10 1299 (minute 99) is field.badFormat in ${name}`, () => {
      const issues = envelopeIssues(grammar(), interchange('1299', '1253'));
      expect(issues.map((i) => [i.kind, i.field])).toEqual([['field.badFormat', 'ISA10']]);
    });

    it(`AC2 REQ-GRM-004 Q-034 GS05 2500 (hour 25) is field.badFormat in ${name}`, () => {
      const issues = envelopeIssues(grammar(), interchange('1253', '2500'));
      expect(issues.map((i) => [i.kind, i.field])).toEqual([['field.badFormat', 'GS05']]);
    });

    // Q-223: GS05 is HHmm[SS[dd]], so the six- and eight-digit forms validate too.
    for (const gs05 of ['125301', '12530199']) {
      it(`AC2 REQ-GRM-004 Q-223 GS05 ${gs05} validates in ${name}`, () => {
        expect(envelopeIssues(grammar(), interchange('1253', gs05))).toEqual([]);
      });
    }

    for (const gs05 of ['1299', '1253019', '125360']) {
      it(`AC2 REQ-GRM-004 Q-223 GS05 ${gs05} is field.badFormat in ${name}`, () => {
        const issues = envelopeIssues(grammar(), interchange('1253', gs05));
        expect(issues.map((i) => [i.kind, i.field])).toEqual([['field.badFormat', 'GS05']]);
      });
    }
  }
});
