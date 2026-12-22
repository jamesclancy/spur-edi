// Input and output trees of the mapping studio (WP-528, section 14 grammar hints): a parsed or
// produced document as display nodes, each answered from WP-206's `pathDocs` and `fieldDocs` so
// hovering it shows the grammar documentation with its layers (REQ-GRM-015 to 017). Reads both
// the section 9 node shape (`{ rec, f, c }`) and plain JSON objects, as the mock returns.
import { type FieldDoc, fieldDocs, type PathDoc, pathDocs } from '@spur/grammar/typegen';
import type { SideGrammar } from './docs';

export interface TreeHint {
  /** `SG25/LIN` for a node, `LIN 1082` for a field. */
  heading: string;
  doc: PathDoc | FieldDoc;
}

export interface DataNode {
  /** Unique within the tree, stable across renders. */
  id: string;
  label: string;
  /** The grammar title, when the grammar knows the node. */
  title?: string;
  /** Leaf value as text. */
  value?: string;
  hint?: TreeHint;
  children: DataNode[];
}

export interface DataTree {
  nodes: DataNode[];
  /** True when the tree was cut at MAX_TREE_ITEMS. */
  truncated: boolean;
}

/** Display nodes per tree: enough for test-case documents, small enough for the DOM. */
export const MAX_TREE_ITEMS = 2_000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isSection9Node = (v: unknown): v is { rec: string; f?: unknown; c?: unknown } =>
  isObject(v) && typeof v.rec === 'string' && (v.f === undefined || isObject(v.f));

const leafText = (v: unknown): string =>
  v === null ? 'null' : typeof v === 'string' ? v : JSON.stringify(v);

class Builder {
  count = 0;
  truncated = false;
  constructor(private readonly g: SideGrammar | undefined) {}

  full(): boolean {
    if (this.count >= MAX_TREE_ITEMS) {
      this.truncated = true;
      return true;
    }
    this.count += 1;
    return false;
  }

  /** The node at `steps`, absolute first, else by its last step (a relative path). */
  path(steps: readonly string[]): PathDoc | undefined {
    if (!this.g || steps.length === 0) return undefined;
    return (
      pathDocs(this.g.resolved, steps.join('/')) ??
      (steps.length > 1 ? pathDocs(this.g.resolved, steps.at(-1) ?? '') : undefined)
    );
  }

  field(recordPath: readonly string[], address: string): FieldDoc | undefined {
    if (!this.g || recordPath.length === 0) return undefined;
    return fieldDocs(this.g.resolved, recordPath.join('/'), address, {
      codeLists: this.g.codeLists,
    });
  }

  node(
    id: string,
    label: string,
    hint: TreeHint | undefined,
    rest: Partial<DataNode> = {},
  ): DataNode {
    return {
      id,
      label,
      ...(hint?.doc.title ? { title: hint.doc.title } : {}),
      ...(hint ? { hint } : {}),
      children: [],
      ...rest,
    };
  }

  /** Section 9: `rec` names the record or group, `f` its fields, `c` its children. */
  section9(value: { rec: string; f?: unknown; c?: unknown }, id: string, parent: string[]) {
    const doc = this.path([...parent, value.rec]);
    // Children continue from the path the grammar matched, so a relative match stays usable.
    const steps = doc ? doc.path.split('/') : [...parent, value.rec];
    const recordPath = doc ? steps : [value.rec];
    const out = this.node(id, value.rec, doc && { heading: doc.path, doc });
    const fields = isObject(value.f) ? value.f : {};
    for (const [fid, fv] of Object.entries(fields)) {
      if (this.full()) break;
      out.children.push(this.fieldNode(fv, `${id}.f.${fid}`, recordPath, fid));
    }
    const children = Array.isArray(value.c) ? value.c : [];
    children.forEach((child, i) => {
      if (this.full()) return;
      out.children.push(this.any(child, `${id}.c${i}`, steps, undefined));
    });
    return out;
  }

  fieldNode(value: unknown, id: string, recordPath: string[], address: string): DataNode {
    const doc = this.field(recordPath, address);
    const hint = doc && { heading: `${doc.record} ${doc.field}`, doc };
    if (Array.isArray(value)) {
      const out = this.node(id, address, hint);
      value.forEach((v, i) => {
        if (this.full()) return;
        out.children.push(this.fieldNode(v, `${id}[${i}]`, recordPath, address));
      });
      return out;
    }
    if (isObject(value)) {
      // A composite: its sub-fields are addressed `C212.7140`.
      const out = this.node(id, address, hint);
      for (const [sub, sv] of Object.entries(value)) {
        if (this.full()) break;
        out.children.push(this.fieldNode(sv, `${id}.${sub}`, recordPath, `${address}.${sub}`));
      }
      return out;
    }
    return this.node(id, address, hint, { value: leafText(value) });
  }

  /** Plain JSON: keys that the grammar knows as paths are nodes, others fields of the record. */
  any(value: unknown, id: string, steps: string[], key: string | undefined): DataNode {
    if (key === undefined && isSection9Node(value)) return this.section9(value, id, steps);
    if (key === undefined) {
      return this.container(value, id, steps, this.node(id, 'document', undefined));
    }
    const doc = this.path([...steps, key]);
    const nodeSteps = doc ? doc.path.split('/') : [...steps, key];
    if (doc) {
      const out = this.node(id, key, { heading: doc.path, doc });
      if (!isObject(value) && !Array.isArray(value)) return { ...out, value: leafText(value) };
      return this.container(value, id, nodeSteps, out);
    }
    if (isObject(value) || Array.isArray(value)) {
      const field = this.field(steps, key);
      const out = this.node(
        id,
        key,
        field && { heading: `${field.record} ${field.field}`, doc: field },
      );
      return this.container(value, id, nodeSteps, out);
    }
    return this.fieldNode(value, id, steps, key);
  }

  container(value: unknown, id: string, steps: string[], out: DataNode): DataNode {
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (this.full()) return;
        const child = this.any(item, `${id}[${i}]`, steps, undefined);
        // An array item is one instance of the node that holds the array.
        out.children.push({
          ...child,
          label: `${out.label}[${i + 1}]`,
          ...(out.hint && !child.hint ? { hint: out.hint } : {}),
          ...(out.title && !child.title ? { title: out.title } : {}),
        });
      });
      return out;
    }
    if (!isObject(value)) return { ...out, value: leafText(value) };
    if (isSection9Node(value))
      return { ...out, children: [this.section9(value, `${id}.n`, steps)] };
    for (const [k, v] of Object.entries(value)) {
      if (this.full()) break;
      out.children.push(this.any(v, `${id}/${k}`, steps, k));
    }
    return out;
  }
}

/**
 * Display nodes for a document tree, with grammar hints from `grammar` when given. An array at
 * the top (several output documents, CR-027) gives one node per document.
 */
export function buildDataTree(value: unknown, grammar: SideGrammar | undefined): DataTree {
  const b = new Builder(grammar);
  const roots = Array.isArray(value) ? value : [value];
  const nodes: DataNode[] = [];
  roots.forEach((root, i) => {
    if (b.full()) return;
    const node = b.any(root, `d${i}`, [], undefined);
    if (isSection9Node(root)) nodes.push(node);
    else
      nodes.push(
        ...(roots.length === 1 ? node.children : [{ ...node, label: `document ${i + 1}` }]),
      );
  });
  return { nodes, truncated: b.truncated };
}
