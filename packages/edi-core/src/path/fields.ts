import { SpurError } from '@spur/domain';
import type { FieldValue, Node } from '../tree/types.ts';
import type { FieldAddress } from './ast.ts';
import { compileFieldAddress, type FieldAddressInput } from './cache.ts';
import { printFieldAddress } from './print.ts';

/** Highest repeat a write may create, so a typo cannot allocate a huge array. */
export const MAX_FIELD_REPEAT = 9999;

type Composite = { [subField: string]: string };

function isComposite(value: FieldValue | undefined): value is Composite {
  return typeof value === 'object' && !Array.isArray(value);
}

/**
 * SPEC-Q-079: `FieldValue` has no list of composites, so repetition 1 of a composite lives under
 * the bare id (`C516`) and repetition n >= 2 under `C516[n]`. `C516[1].5025` equals `C516.5025`.
 */
function compositeKey(address: FieldAddress): string {
  const repeat = address.repeat ?? 1;
  return repeat === 1 ? address.field : `${address.field}[${repeat}]`;
}

/**
 * Reads a field (section 9 field addresses). A simple field stored as a string is repetition 1;
 * a list holds repetitions in order. Returns `null` when the field is absent or has another shape.
 */
export function getField(node: Node, address: FieldAddressInput): string | null {
  const a = compileFieldAddress(address);
  if (a.sub !== undefined) {
    const value = own(node.f, compositeKey(a));
    return isComposite(value) ? (own(value, a.sub) ?? null) : null;
  }
  const value = own(node.f, a.field);
  const i = (a.repeat ?? 1) - 1;
  if (typeof value === 'string') return i === 0 ? value : null;
  if (Array.isArray(value)) return value[i] ?? null;
  return null;
}

/**
 * Writes a field; `null` removes it. Writing a composite sub-field where a simple value is stored,
 * or the reverse, throws `MAPPING_ERROR` rather than dropping data.
 */
export function setField(node: Node, address: FieldAddressInput, value: string | null): void {
  const a = compileFieldAddress(address);
  if ((a.repeat ?? 1) > MAX_FIELD_REPEAT) {
    throw new SpurError('MAPPING_ERROR', `A field repeat above ${MAX_FIELD_REPEAT} was written`, {
      details: { field: printFieldAddress(a) },
    });
  }
  if (a.sub !== undefined) setSubField(node, a, a.sub, value);
  else setSimpleField(node, a, value);
}

function setSubField(node: Node, a: FieldAddress, sub: string, value: string | null): void {
  const key = compositeKey(a);
  const current = own(node.f, key);
  if (current !== undefined && !isComposite(current)) throw shapeError(a, 'composite');
  if (value === null) {
    if (current === undefined) return;
    delete current[sub];
    if (Object.keys(current).length === 0) delete node.f[key];
    return;
  }
  const composite = current ?? {};
  composite[sub] = value;
  node.f[key] = composite;
}

function setSimpleField(node: Node, a: FieldAddress, value: string | null): void {
  const current = own(node.f, a.field);
  if (isComposite(current)) throw shapeError(a, 'simple');
  const i = (a.repeat ?? 1) - 1;
  const list = current === undefined ? [] : typeof current === 'string' ? [current] : current;
  if (value === null) {
    if (i >= list.length) return;
    list[i] = '';
    while (list.length > 0 && list.at(-1) === '') list.pop();
  } else {
    while (list.length < i) list.push('');
    list[i] = value;
  }
  if (list.length === 0) delete node.f[a.field];
  else if (list.length === 1 && !Array.isArray(current)) node.f[a.field] = list[0] as string;
  else node.f[a.field] = list;
}

function shapeError(a: FieldAddress, expected: 'simple' | 'composite'): SpurError {
  return new SpurError('MAPPING_ERROR', `Field is not a ${expected} field`, {
    details: { field: printFieldAddress(a) },
  });
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
