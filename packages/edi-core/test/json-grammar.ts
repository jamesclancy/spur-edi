// Loads the ACME JSON order sample grammar (WP-006) through Vite's import.meta.glob.
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';

const files = import.meta.glob('../../grammar-packs/samples/json/acme_order_v1.sample.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const acmeDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'json');

const cache = new GrammarCache();

/** The ACME JSON order sample, optionally with changes for strictness and structure variants. */
export function acmeGrammar(change?: (doc: GrammarDocument) => GrammarDocument): EffectiveGrammar {
  const doc = change === undefined ? acmeDoc : change(structuredClone(acmeDoc));
  return loadGrammar('json/acme_order_v1@1', grammarSource([doc]), cache).compiled;
}
