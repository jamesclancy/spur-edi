// Loads the ZZ_DEMO_ORDER x12 sample grammar (WP-006): the real envelope around an invented,
// fictional transaction set (REQ-GRM-012, Q-007).
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';

const files = import.meta.glob('../../grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const demoDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'yaml');

const cache = new GrammarCache();

/** The demo order sample, optionally changed for variants. */
export function demoGrammar(change?: (doc: GrammarDocument) => GrammarDocument): EffectiveGrammar {
  const doc = change === undefined ? demoDoc : change(structuredClone(demoDoc));
  return loadGrammar('x12/ZZ_DEMO_ORDER@1', grammarSource([doc]), cache).compiled;
}
