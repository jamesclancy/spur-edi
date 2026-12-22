// Loads the ACME XML order sample grammar (WP-006, prefixed ids per Q-166) through
// Vite's import.meta.glob, so tests need no Node I/O.
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';

const files = import.meta.glob('../../grammar-packs/samples/xml/acme_order_v1.sample.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const xmlDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'yaml');

const cache = new GrammarCache();

/** The XML sample grammar, optionally changed for syntax and strictness variants. */
export function xmlGrammar(change?: (doc: GrammarDocument) => GrammarDocument): EffectiveGrammar {
  const doc = change === undefined ? xmlDoc : change(structuredClone(xmlDoc));
  return loadGrammar('xml/acme_order_v1@1', grammarSource([doc]), cache).compiled;
}
