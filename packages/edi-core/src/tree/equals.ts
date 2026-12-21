import type { FieldValue, Node } from './types.ts';

/**
 * Structural equality of two field values. Key order of composites does not matter; the order of
 * repeats does.
 */
export function fieldValueEquals(a: FieldValue, b: FieldValue): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, i) => value === b[i]);
  }
  return recordEquals(a, b, (x, y) => x === y);
}

/**
 * Structural equality of two trees: same `rec`, same fields (key order ignored) and the same
 * children in the same order. A missing `c` equals an empty `c`. Iterative, so very deep trees do
 * not exhaust the stack.
 */
export function treeEquals(a: Node, b: Node): boolean {
  const stack: Array<[Node, Node]> = [[a, b]];
  for (let pair = stack.pop(); pair !== undefined; pair = stack.pop()) {
    const [x, y] = pair;
    if (x.rec !== y.rec || !recordEquals(x.f, y.f, fieldValueEquals)) return false;
    const xc = x.c ?? [];
    const yc = y.c ?? [];
    if (xc.length !== yc.length) return false;
    xc.forEach((child, i) => {
      stack.push([child, yc[i] as Node]);
    });
  }
  return true;
}

function recordEquals<T>(
  a: Record<string, T>,
  b: Record<string, T>,
  equals: (x: T, y: T) => boolean,
): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && equals(a[key] as T, b[key] as T));
}
