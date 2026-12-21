// Loads the ACME fixed-width order sample grammar (WP-006) through Vite's import.meta.glob.
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';

const files = import.meta.glob('../../grammar-packs/samples/fixed/acme_order_v1.sample.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const fixedDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'yaml');

const cache = new GrammarCache();

/** The ACME fixed-width order sample, optionally changed for strictness and layout variants. */
export function fixedGrammar(change?: (doc: GrammarDocument) => GrammarDocument): EffectiveGrammar {
  const doc = change === undefined ? fixedDoc : change(structuredClone(fixedDoc));
  return loadGrammar('fixed/acme_order_v1@1', grammarSource([doc]), cache).compiled;
}
