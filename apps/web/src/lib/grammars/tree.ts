// Tree preview model (WP-510): the grammar and its `extends` chain resolved with the WP-102
// resolver (REQ-GRM-002), flattened into nodes that carry their documentation and the layer each
// documentation property came from (REQ-GRM-017). Pure, so the reference page can reuse it.
import { isSpurError } from '@spur/domain';
import {
  DOC_KEYS,
  type DocKey,
  type DocProvenance,
  type Documentation,
  type Field,
  type GrammarDocument,
  grammarSource,
  type LayerId,
  type RecordDef,
  type ResolvedGrammar,
  resolveGrammar,
  type StructureNode,
  type SubField,
} from '@spur/grammar';

/** A grammar as the API returns it, with its `extends` chain. */
export interface ApiGrammarLayer {
  id: string;
  messageType: string;
  version: number;
  shared: boolean;
  title?: string | null;
  body: unknown;
  extends?: ApiGrammarLayer | null;
}

export type ResolveResult =
  | {
      ok: true;
      grammar: GrammarDocument;
      provenance: DocProvenance;
      /** The resolver's result, for the typegen documentation lookup (WP-511). */
      resolved: ResolvedGrammar;
      /** Display label per layer id, such as `Base pack ORDERS_D96A v1`. */
      labels: ReadonlyMap<LayerId, string>;
    }
  | { ok: false; message: string };

/** The API's chain, the requested grammar first: `[g, g.extends, g.extends.extends, …]`. */
export function chainOf(grammar: ApiGrammarLayer): ApiGrammarLayer[] {
  const out: ApiGrammarLayer[] = [];
  for (let g: ApiGrammarLayer | null | undefined = grammar; g; g = g.extends) out.push(g);
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const layerOf = (body: Record<string, unknown>): LayerId =>
  `${String(body.editype)}/${String(body.messageType)}@${String(body.version)}`;

// SPEC-Q-151: the API's `extends` relation, not the body's `extends` ref, decides each base.
/**
 * Resolves the chain, the requested grammar first. `draft` replaces the top layer's saved body,
 * so the preview follows the editor. The API's `extends` relation decides each layer's base.
 */
export function resolveLayers(layers: readonly ApiGrammarLayer[], draft?: unknown): ResolveResult {
  const bodies = layers.map((layer, i) => (i === 0 && draft !== undefined ? draft : layer.body));
  if (!bodies.every(isObject)) return { ok: false, message: 'A grammar body is not an object' };
  const docs = bodies.map((body, i) => {
    const parent = bodies[i + 1];
    return { ...body, ...(parent ? { extends: layerOf(parent) } : {}) } as GrammarDocument;
  });
  const top = docs[0];
  if (!top) return { ok: false, message: 'No grammar' };
  const labels = new Map<LayerId, string>();
  docs.forEach((doc, i) => {
    const kind = i < docs.length - 1 ? 'Overlay' : layers[i]?.shared ? 'Base pack' : 'Base grammar';
    labels.set(
      layerOf(doc as unknown as Record<string, unknown>),
      `${kind} ${doc.messageType} v${doc.version}`,
    );
  });
  try {
    const resolved = resolveGrammar(
      layerOf(top as unknown as Record<string, unknown>) as never,
      grammarSource(docs),
    );
    return {
      ok: true,
      grammar: resolved.grammar,
      provenance: resolved.provenance,
      resolved,
      labels,
    };
  } catch (error) {
    if (!isSpurError(error)) throw error;
    const issues = (error.details as { issues?: { path: string; message: string }[] } | undefined)
      ?.issues;
    const detail = issues?.length
      ? `: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`
      : '';
    return { ok: false, message: `${error.message}${detail}` };
  }
}

export interface DocBadge {
  layer: LayerId;
  label: string;
  keys: DocKey[];
}

interface Documented {
  key: string;
  id: string;
  title?: string;
  usage?: string;
  description?: string;
  example?: string;
  notes?: string;
  seeAlso?: string[];
  deprecated?: string;
  badges: DocBadge[];
}

export interface TreeField extends Documented {
  type?: string;
  length?: string;
  codes?: string;
  children: TreeField[];
}

export interface TreeNode extends Documented {
  kind: 'group' | 'record';
  occurs: string;
  fields: TreeField[];
  children: TreeNode[];
}

export interface GrammarTreeModel {
  root: Documented & { messageType: string; version: number };
  nodes: TreeNode[];
  /** Every structure node by key. */
  index: ReadonlyMap<string, TreeNode>;
}

type Prov = Partial<Record<DocKey, LayerId>>;

function badges(prov: Prov, labels: ReadonlyMap<LayerId, string>): DocBadge[] {
  const out: DocBadge[] = [];
  for (const key of DOC_KEYS) {
    const layer = prov[key];
    if (!layer) continue;
    let badge = out.find((b) => b.layer === layer);
    if (!badge) {
      badge = { layer, label: labels.get(layer) ?? layer, keys: [] };
      out.push(badge);
    }
    badge.keys.push(key);
  }
  return out;
}

function docs(
  key: string,
  id: string,
  doc: Documentation,
  prov: Prov,
  labels: ReadonlyMap<LayerId, string>,
): Documented {
  return {
    key,
    id,
    ...(doc.title !== undefined && { title: doc.title }),
    ...(doc.usage !== undefined && { usage: doc.usage }),
    ...(doc.description !== undefined && { description: doc.description }),
    ...(doc.example !== undefined && { example: doc.example }),
    ...(doc.notes !== undefined && { notes: doc.notes }),
    ...(doc.seeAlso !== undefined && { seeAlso: doc.seeAlso }),
    ...(doc.deprecated !== undefined && { deprecated: doc.deprecated.reason }),
    badges: badges(prov, labels),
  };
}

function lengthOf(f: { min?: number; max?: number }): string | undefined {
  if (f.min === undefined && f.max === undefined) return undefined;
  return `${f.min ?? ''}..${f.max ?? ''}`;
}

/** Builds the tree preview model from a resolved grammar. */
export function buildGrammarTree(resolved: Extract<ResolveResult, { ok: true }>): GrammarTreeModel {
  const { grammar, provenance, labels } = resolved;
  const prov = (key: string): Prov => ({ ...(provenance.get(key) ?? {}) });
  const index = new Map<string, TreeNode>();

  const field = (recordId: string, f: Field | SubField, address: string): TreeField => ({
    ...docs(`field:${recordId}/${address}`, f.id, f, prov(`field:${recordId}/${address}`), labels),
    ...('type' in f && f.type !== undefined && { type: f.type }),
    ...(lengthOf(f) !== undefined && { length: lengthOf(f) }),
    ...('codes' in f && f.codes !== undefined && { codes: f.codes }),
    children: ('composite' in f ? (f.composite ?? []) : []).map((sub) =>
      field(recordId, sub, `${address}.${sub.id}`),
    ),
  });

  const walk = (nodes: readonly StructureNode[], at: string): TreeNode[] => {
    const seen = new Map<string, number>();
    return nodes.map((node) => {
      const name = node.group ?? (node.record as string);
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      const key = `${at}${at.endsWith(':') ? '' : '/'}${name}${n > 1 ? `[${n}]` : ''}`;
      const record: RecordDef | undefined = node.record
        ? grammar.records?.[node.record]
        : undefined;
      // A record node shows the record's documentation; the structure node's own notes win.
      const doc: Documentation = { ...(record ?? {}), ...pickDocs(node) };
      const p = { ...(record ? prov(`record:${name}`) : {}), ...prov(key) };
      const tree: TreeNode = {
        ...docs(key, name, doc, p, labels),
        kind: node.group ? 'group' : 'record',
        occurs: `${node.min ?? 0}..${node.max ?? 1}`,
        fields: (record?.fields ?? []).map((f) => field(name, f, f.id)),
        children: node.children ? walk(node.children, key) : [],
      };
      index.set(key, tree);
      return tree;
    });
  };

  return {
    root: {
      ...docs('grammar', grammar.messageType, grammar, prov('grammar'), labels),
      messageType: grammar.messageType,
      version: grammar.version,
    },
    nodes: walk(grammar.structure ?? [], 'structure:'),
    index,
  };
}

function pickDocs(node: Documentation): Documentation {
  const out: Record<string, unknown> = {};
  for (const k of DOC_KEYS) if (node[k] !== undefined) out[k] = node[k];
  return out as Documentation;
}

/**
 * The tree node a parse issue belongs to (REQ-GRM-004): its node path (`SG25[3]/QTY[1]`) with
 * filters and indexes dropped, or else the first node for its record id.
 */
export function nodeKeyForIssue(
  tree: GrammarTreeModel,
  issue: { path?: string | null; recordId?: string | null },
): string | null {
  if (issue.path) {
    const key = `structure:${issue.path
      .split('/')
      .map((step) => step.replace(/\[.*$/, ''))
      .join('/')}`;
    if (tree.index.has(key)) return key;
  }
  if (issue.recordId) {
    for (const [key, node] of tree.index) {
      if (node.kind === 'record' && node.id === issue.recordId) return key;
    }
  }
  return null;
}
