// The from and to grammars of a mapping (WP-511): picked from `grammars` by message type and
// resolved with their `extends` chain in the browser, for the generated types and documentation.
import type { CodeListSource } from '@spur/grammar/typegen';
import type { CodeListMeanings } from '../grammars/reference';
import { type ApiGrammarLayer, chainOf, resolveLayers } from '../grammars/tree';
import type { SideGrammar } from './docs';

export interface CandidateGrammar extends ApiGrammarLayer {
  status: 'DRAFT' | 'PUBLISHED' | 'RETIRED';
}

const rank = (g: CandidateGrammar) =>
  (g.status === 'PUBLISHED' ? 0 : g.status === 'DRAFT' ? 2 : 4) + (g.shared ? 1 : 0);

/**
 * The grammar a mapping's message type uses: exact message type, published before draft, the
 * tenant's own before a shared pack, then the highest version. Null when none matches.
 */
export function pickGrammar(
  candidates: readonly CandidateGrammar[],
  messageType: string,
): CandidateGrammar | null {
  const exact = candidates.filter((g) => g.messageType === messageType && g.status !== 'RETIRED');
  exact.sort((a, b) => rank(a) - rank(b) || b.version - a.version);
  return exact[0] ?? null;
}

/** The grammar resolved for the lookup and the types, or an error message. */
export function resolveSide(
  layer: ApiGrammarLayer,
  codeLists?: CodeListSource,
): { ok: true; side: SideGrammar } | { ok: false; message: string } {
  const result = resolveLayers(chainOf(layer));
  if (!result.ok) return result;
  return {
    ok: true,
    side: { resolved: result.resolved, labels: result.labels, ...(codeLists ? { codeLists } : {}) },
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Code list ids named by `codes` on any field of the chain's records, in first-use order. */
export function codeListIds(layer: ApiGrammarLayer): string[] {
  const out = new Set<string>();
  const visit = (fields: unknown) => {
    if (!Array.isArray(fields)) return;
    for (const f of fields) {
      if (!isObject(f)) continue;
      if (typeof f.codes === 'string') out.add(f.codes);
      visit(f.composite);
    }
  };
  for (const g of chainOf(layer)) {
    const records = isObject(g.body) && isObject(g.body.records) ? g.body.records : {};
    for (const rec of Object.values(records)) if (isObject(rec)) visit(rec.fields);
  }
  return [...out];
}

/** The lookup's code source over meanings fetched by code list code. */
export function codeSource(meanings: ReadonlyMap<string, CodeListMeanings>): CodeListSource {
  return (id) => meanings.get(id)?.entries;
}
