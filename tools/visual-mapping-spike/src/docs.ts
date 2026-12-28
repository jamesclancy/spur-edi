// Grammar documentation for flow nodes (WP-710, Q-747 point 1, REQ-GRM-018). The editor reads the
// same lookups the Monaco hover uses (WP-206 `pathDocs` and `fieldDocs`), so a read node shows the
// input field's title and usage and a target node the output field's. A path the grammar does not
// know gets no entry, which an editor would flag before the script is ever compiled.
import { fieldDocs, pathDocs, type ResolvedGrammar } from '@spur/grammar';
import type { FlowNode } from './flow.ts';

export interface NodeDocs {
  title?: string;
  usage?: string;
}

/** Docs by node id for the read and target nodes whose path (and field) the grammars know. */
export function nodeDocs(
  nodes: readonly FlowNode[],
  input: ResolvedGrammar,
  output: ResolvedGrammar,
): Map<string, NodeDocs> {
  const out = new Map<string, NodeDocs>();
  for (const n of nodes) {
    if (n.data.kind !== 'read' && n.data.kind !== 'target') continue;
    const grammar = n.data.kind === 'read' ? input : output;
    const [path = '', field] = n.data.label.split(' · ');
    const doc = field === undefined ? pathDocs(grammar, path) : fieldDocs(grammar, path, field);
    if (doc === undefined) continue;
    out.set(n.id, {
      ...(doc.title === undefined ? {} : { title: doc.title }),
      ...(doc.usage === undefined ? {} : { usage: doc.usage }),
    });
  }
  return out;
}
