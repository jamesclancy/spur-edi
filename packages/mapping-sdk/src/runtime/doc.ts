import { SpurError } from '@spur/domain';
import {
  addPath,
  compilePath,
  count,
  getField,
  type Node,
  removePath,
  select,
  selectOne,
  setField,
} from '@spur/edi-core';
import type { Doc, DocNode, Editype, Decimal as SdkDecimal } from '../../index.js';
import { applyWrites, compileFields } from './fields.ts';
import type { ReadTracker } from './reads.ts';
import { fieldText, mappingError, parseDecimalText, requireString } from './values.ts';

// `Doc` and `DocNode` over the edi-core tree and path engine (section 9, section 10, Q-029).
// Paths and field addresses are parsed by edi-core; an invalid one is `MAPPING_ERROR`.

/** The tree and type behind a `Doc` this runtime made; mappings never see the raw tree. */
export interface DocState {
  readonly editype: Editype;
  readonly messageType: string;
  readonly root: Node;
}

const states = new WeakMap<object, DocState>();

/** The state of a `Doc` made by `createDoc`, or `undefined` for any other value. */
export function docState(value: unknown): DocState | undefined {
  return typeof value === 'object' && value !== null ? states.get(value) : undefined;
}

/** Finds the node whose children hold `target`, walking from `root` without recursion. */
function findParent(root: Node, target: Node): Node | undefined {
  const stack: Node[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const children = node.c;
    if (children === undefined) continue;
    for (const child of children) {
      if (child === target) return node;
      stack.push(child);
    }
  }
  return undefined;
}

/** One `DocNode` wrapper per node and document, so the same node gives the same object. */
class Wrappers {
  readonly #root: Node;
  readonly #cache = new WeakMap<Node, DocNode>();
  readonly #tracker: ReadTracker | undefined;

  constructor(root: Node, tracker: ReadTracker | undefined) {
    this.#root = root;
    this.#tracker = tracker;
  }

  /**
   * The wrapper of `node`. `path` is the node's structure path, which read tracking needs: the
   * same node is always reached by the same record and group names.
   */
  wrap(node: Node, path: string): DocNode {
    let wrapper = this.#cache.get(node);
    if (wrapper === undefined) {
      wrapper = this.#create(node, path);
      this.#cache.set(node, wrapper);
    }
    return wrapper;
  }

  #create(node: Node, at: string): DocNode {
    const wrappers = this;
    const root = this.#root;
    const tracker = this.#tracker;
    const self: DocNode = Object.freeze({
      get rec() {
        return node.rec;
      },
      get(field: string): string | null {
        const address = requireString(field, 'A field address');
        const value = getField(node, address);
        tracker?.field(at, address);
        return value;
      },
      set(field: string, value: string | number | SdkDecimal | null): DocNode {
        const address = requireString(field, 'A field address');
        const text = fieldText(value, address);
        if (text !== undefined) setField(node, address, text);
        return self;
      },
      one(relPath: string): DocNode | null {
        const path = requireString(relPath, 'A path');
        const found = selectOne(node, path);
        const to = tracker === undefined ? '' : tracker.path(at, path);
        return found === null ? null : wrappers.wrap(found, to);
      },
      all(relPath: string): DocNode[] {
        const path = requireString(relPath, 'A path');
        const found = select(node, path);
        const to = tracker === undefined ? '' : tracker.path(at, path);
        return found.map((n) => wrappers.wrap(n, to));
      },
      add(relPath: string, fields?: object): DocNode {
        const path = requireString(relPath, 'A path');
        const writes = compileFields(fields);
        const created = addPath(node, path);
        applyWrites(created, writes);
        return wrappers.wrap(created, tracker === undefined ? '' : stepNames(at, path));
      },
      remove(): void {
        // A node already removed, or removed with its parent, is left as it is.
        const parent = findParent(root, node);
        if (parent === undefined) return;
        const siblings = parent.c as Node[];
        siblings.splice(siblings.indexOf(node), 1);
      },
    });
    return self;
  }
}

/** The structure path `relPath` leads to from `base`, without recording reads. */
function stepNames(base: string, relPath: string): string {
  let at = base;
  for (const step of compilePath(relPath).steps) at = at === '' ? step.name : `${at}/${step.name}`;
  return at;
}

/**
 * A `Doc` over `tree` (section 10). Reads go through the edi-core path engine; `add` creates
 * missing parent groups, `set` updates the first match or creates it, `remove` counts. With a
 * `tracker` (the test bench's read tracking), every field and filter read is recorded.
 */
export function createDoc(
  tree: Node,
  editype: Editype,
  messageType: string,
  tracker?: ReadTracker,
): Doc {
  const root = tree;
  const wrappers = new Wrappers(root, tracker);
  const value = (path: string, field: string): string | null => {
    const p = requireString(path, 'A path');
    const node = selectOne(root, p);
    const found = node === null ? null : getField(node, requireString(field, 'A field address'));
    // Tracking never throws: a run behaves the same with it on (an unchecked field is skipped).
    if (tracker !== undefined && typeof field === 'string')
      tracker.field(tracker.path('', p), field);
    return found;
  };
  const doc: Doc = Object.freeze({
    editype,
    messageType,
    one(path: string): DocNode | null {
      const p = requireString(path, 'A path');
      const node = selectOne(root, p);
      const to = tracker === undefined ? '' : tracker.path('', p);
      return node === null ? null : wrappers.wrap(node, to);
    },
    all(path: string): DocNode[] {
      const p = requireString(path, 'A path');
      const found = select(root, p);
      const to = tracker === undefined ? '' : tracker.path('', p);
      return found.map((n) => wrappers.wrap(n, to));
    },
    count(path: string): number {
      const p = requireString(path, 'A path');
      const n = count(root, p);
      tracker?.path('', p);
      return n;
    },
    value,
    require(path: string, field: string): string {
      const v = value(path, field);
      if (v === null) throw new SpurError('FIELD_MISSING', `Field ${field} is missing at ${path}`);
      return v;
    },
    decimal(path: string, field: string): SdkDecimal | null {
      const v = value(path, field);
      if (v === null) return null;
      // A decimal.js instance; the SDK interface lists the members mappings may rely on.
      return parseDecimalText(v, path, field) as unknown as SdkDecimal;
    },
    add(path: string, fields?: object): DocNode {
      const p = requireString(path, 'A path');
      const writes = compileFields(fields);
      const created = addPath(root, p);
      applyWrites(created, writes);
      return wrappers.wrap(created, tracker === undefined ? '' : stepNames('', p));
    },
    set(path: string, fields: object): DocNode {
      const p = requireString(path, 'A path');
      const writes = compileFields(fields);
      const node = selectOne(root, p) ?? addPath(root, p);
      applyWrites(node, writes);
      return wrappers.wrap(node, tracker === undefined ? '' : stepNames('', p));
    },
    remove(path: string): number {
      return removePath(root, requireString(path, 'A path'));
    },
  });
  states.set(doc, { editype, messageType, root });
  return doc;
}

/** Throws `MAPPING_ERROR` unless `value` is a `Doc` made by this runtime. */
export function requireDoc(value: unknown, what: string): DocState {
  const state = docState(value);
  if (state === undefined) throw mappingError(`${what} must be a Doc from the SDK`);
  return state;
}
