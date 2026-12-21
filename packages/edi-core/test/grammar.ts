// Loads the ORDERS sample grammar through Vite's import.meta.glob, so tests need no Node I/O.
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';
import type { RecordToken } from '../src/index.ts';

declare global {
  interface ImportMeta {
    glob(
      pattern: string | string[],
      options: { query: '?raw'; import: 'default'; eager: true },
    ): Record<string, string>;
  }
}

const files = import.meta.glob('../../grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const ordersDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'yaml');

const cache = new GrammarCache();

/** The ORDERS sample, optionally under a partner overlay (for strictness variants). */
export function ordersGrammar(overlay?: Partial<GrammarDocument>): EffectiveGrammar {
  if (overlay === undefined) {
    return loadGrammar('edifact/ORDERS_D96A@1', grammarSource([ordersDoc]), cache).compiled;
  }
  const partner: GrammarDocument = {
    grammar: 1,
    editype: 'edifact',
    messageType: 'ORDERS_PARTNER',
    version: 1,
    extends: 'edifact/ORDERS_D96A@1',
    ...overlay,
  };
  return loadGrammar('edifact/ORDERS_PARTNER@1', grammarSource([ordersDoc, partner]), cache)
    .compiled;
}

/** Numbers tokens as segments 1..n with a fake 20-byte width, so offsets are predictable. */
export function numbered(ids: readonly (string | RecordToken)[]): RecordToken[] {
  return ids.map((t, i) => {
    const base = typeof t === 'string' ? { id: t, fields: {} } : t;
    return { ...base, segment: i + 1, offset: i * 20 };
  });
}

/** A valid ORDERS record stream with `lines` order lines of one LIN and one QTY each. */
export function* orderLines(lines: number): Generator<RecordToken> {
  let segment = 0;
  const token = (id: string, fields: RecordToken['fields'] = {}): RecordToken => {
    segment++;
    return { id, fields, segment, offset: (segment - 1) * 20 };
  };
  yield token('UNH', { '0062': '1' });
  yield token('BGM', { '1004': 'PO-1' });
  yield token('DTM');
  yield token('NAD');
  for (let i = 1; i <= lines; i++) {
    yield token('LIN', { '1082': String(i) });
    yield token('QTY', { C186: { '6063': '21', '6060': '1' } });
  }
  yield token('UNS');
  yield token('UNT');
}
