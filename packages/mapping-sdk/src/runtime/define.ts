import type { MappingDef } from '../../index.js';
import { mappingError } from './values.ts';

const EDITYPES: ReadonlySet<string> = new Set([
  'edifact',
  'x12',
  'xml',
  'json',
  'csv',
  'fixed',
  'raw',
]);

/** True for a valid editype (Q-014). */
export const isEditype = (value: unknown): boolean =>
  typeof value === 'string' && EDITYPES.has(value);

function checkType(value: unknown, what: string): void {
  const t = value as { editype?: unknown; messageType?: unknown } | null;
  if (typeof t !== 'object' || t === null || !isEditype(t.editype)) {
    throw mappingError(`defineMapping ${what}.editype must be one of the seven editypes`);
  }
  if (typeof t.messageType !== 'string' || t.messageType.length === 0) {
    throw mappingError(`defineMapping ${what}.messageType must be a non-empty string`);
  }
}

/** Section 10 `defineMapping`: checks the shape and returns its argument unchanged. */
export function defineMapping<From extends string = string, To extends string = string>(
  def: MappingDef<From, To>,
): MappingDef<From, To> {
  if (typeof def !== 'object' || def === null) throw mappingError('defineMapping needs an object');
  checkType(def.from, 'from');
  checkType(def.to, 'to');
  if (typeof def.map !== 'function') throw mappingError('defineMapping map must be a function');
  return def;
}
