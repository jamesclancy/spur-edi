import { Decimal, type FieldValue, type Node, parseFieldAddress, setField } from '@spur/edi-core';
import { fieldText, mappingError } from './values.ts';

// `Fields` objects for `add` and `set` (section 10, Q-014), turned into tree writes over the
// section 9 field model: a field holds a string, a list of repeats or one composite.
//
// SPEC-Q-238 (decided): the nested shapes the tree model can hold, and only those:
// - `{ f: scalar }` writes field address `f` (`1004`, `C507.2005`, `C516[2].5025`, `qty[2]`);
// - `{ f: { sub: scalar } }` writes the composite sub-fields `f.sub`;
// - `{ f: [scalar, ...] }` replaces simple field `f` with that list of repeats;
// - `{ f: [{ sub: scalar }, ...] }` replaces composite `f` and its repeats `f[2]`, `f[3]`, ...;
// - `{ f: [] }` removes field `f`.
// Deeper nesting has no place in the tree model and is `MAPPING_ERROR`.

/** One write on a node, checked before any node is created. */
export type FieldWrite = (node: Node) => void;

type Scalar = string | number | Decimal | null | undefined;

const isScalar = (value: unknown): value is Scalar =>
  value === null ||
  value === undefined ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  Decimal.isDecimal(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !Decimal.isDecimal(value);

/** Checks that `key` is a bare field id (no repeat, no sub-field). */
function bareField(key: string, what: string): string {
  const address = parseFieldAddress(key);
  if (address.repeat !== undefined || address.sub !== undefined) {
    throw mappingError(`Field ${key}: ${what} needs a plain field id`);
  }
  return key;
}

/** A composite's sub-field values as tree text; `null` removes a sub-field. */
function compositeEntries(
  key: string,
  value: Record<string, unknown>,
): Array<[string, string | null]> {
  const entries: Array<[string, string | null]> = [];
  for (const [sub, v] of Object.entries(value)) {
    if (!isScalar(v)) throw mappingError(`Field ${key}.${sub} is nested too deeply`);
    const text = fieldText(v, `${key}.${sub}`);
    if (text !== undefined) entries.push([sub, text]);
  }
  return entries;
}

function compositeWrite(address: string, value: Record<string, unknown>): FieldWrite {
  const entries = compositeEntries(address, value);
  // Sub-field ids are checked now, so a bad one fails before anything is written.
  for (const [sub] of entries) parseFieldAddress(`${address}.${sub}`);
  return (node) => {
    for (const [sub, text] of entries) setField(node, `${address}.${sub}`, text);
  };
}

function listWrite(key: string, items: readonly unknown[]): FieldWrite {
  bareField(key, 'a list');
  if (items.length === 0) {
    return (node) => {
      delete node.f[key];
      for (const k of Object.keys(node.f)) if (k.startsWith(`${key}[`)) delete node.f[k];
    };
  }
  if (items.every(isScalar)) {
    const list = items.map((item, i) => fieldText(item, `${key}[${i + 1}]`) ?? '');
    return (node) => {
      for (const k of Object.keys(node.f)) if (k.startsWith(`${key}[`)) delete node.f[k];
      node.f[key] = list;
    };
  }
  if (items.every(isPlainObject)) {
    // SPEC-Q-079: repeat 1 of a composite lives under `key`, repeat n >= 2 under `key[n]`.
    const composites = items.map((item, i) => {
      const at = i === 0 ? key : `${key}[${i + 1}]`;
      const value: Record<string, string> = {};
      for (const [sub, text] of compositeEntries(at, item)) {
        parseFieldAddress(`${at}.${sub}`);
        if (text !== null) value[sub] = text;
      }
      return [at, value] as const;
    });
    return (node) => {
      delete node.f[key];
      for (const k of Object.keys(node.f)) if (k.startsWith(`${key}[`)) delete node.f[k];
      for (const [at, value] of composites) {
        if (Object.keys(value).length > 0) node.f[at] = value as FieldValue;
      }
    };
  }
  throw mappingError(`Field ${key} mixes values and objects, or nests lists`);
}

/**
 * Turns a `Fields` object into tree writes. Every key and value is checked first, so a bad entry
 * throws `MAPPING_ERROR` before the caller creates or changes a node.
 */
export function compileFields(fields: unknown): FieldWrite[] {
  if (fields === undefined) return [];
  if (!isPlainObject(fields)) throw mappingError('Fields must be an object');
  const writes: FieldWrite[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (isScalar(value)) {
      parseFieldAddress(key);
      const text = fieldText(value, key) as string | null;
      writes.push((node) => setField(node, key, text));
    } else if (Array.isArray(value)) {
      writes.push(listWrite(key, value));
    } else if (isPlainObject(value)) {
      const address = parseFieldAddress(key);
      if (address.sub !== undefined) throw mappingError(`Field ${key} is nested too deeply`);
      writes.push(compositeWrite(key, value));
    } else {
      throw mappingError(`Field ${key} must be a string, number, Decimal, null, object or list`);
    }
  }
  return writes;
}

/** Applies compiled writes to a node. */
export function applyWrites(node: Node, writes: readonly FieldWrite[]): void {
  for (const write of writes) write(node);
}
