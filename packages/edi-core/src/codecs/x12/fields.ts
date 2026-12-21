// Element positions and field ids. X12 elements are positional: element `n` of a segment is the
// grammar record's field `n`. A position the grammar does not define, or any position of a record
// it does not define, is keyed `<tag><nn>` (`ZHD04`), the usual X12 element reference, and a
// component the grammar does not define is keyed by its two-digit position (`01`).
import type { Field, GrammarDocument, StructureNode } from '@spur/grammar';
import type { FieldValue } from '../../tree/types.ts';

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Key of element `n` (1-based) of a segment `tag` that has no grammar field there. */
export const positionalId = (tag: string, n: number): string => `${tag}${pad2(n)}`;

/** Key of component `n` (1-based) without a grammar sub-field. */
export const componentId = (n: number): string => pad2(n);

/** The grammar's field definitions per record id. */
export type RecordDefs = ReadonlyMap<string, readonly Field[]>;

export function recordDefs(grammar: GrammarDocument): RecordDefs {
  return new Map(Object.entries(grammar.records ?? {}).map(([id, def]) => [id, def.fields ?? []]));
}

/** Every record id the grammar's structure names. */
export function structureRecordIds(grammar: GrammarDocument): ReadonlySet<string> {
  const ids = new Set<string>();
  const walk = (nodes: readonly StructureNode[]): void => {
    for (const node of nodes) {
      if (node.group === undefined) ids.add(node.record);
      else walk(node.children);
    }
  };
  walk(grammar.structure ?? []);
  return ids;
}

/** Field id of element `n` of `tag`. */
export function fieldIdAt(defs: readonly Field[] | undefined, tag: string, n: number): string {
  return defs?.[n - 1]?.id ?? positionalId(tag, n);
}

/** The 1-based element position of field `key` of `tag`, or undefined when it has none. */
export function positionOf(
  defs: readonly Field[] | undefined,
  tag: string,
  key: string,
): number | undefined {
  const index = defs?.findIndex((d) => d.id === key) ?? -1;
  if (index >= 0) return index + 1;
  if (!key.startsWith(tag)) return undefined;
  const rest = key.slice(tag.length);
  if (!/^\d{2,4}$/.test(rest)) return undefined;
  const n = Number(rest);
  return n >= 1 ? n : undefined;
}

/** Sets an own property, whatever its name (a field id may be `__proto__`). */
export function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** The value of one element as read: a string, repetitions, or components by sub-field id. */
export function elementValue(
  text: string,
  def: Field | undefined,
  separators: { readonly component: string; readonly repetition?: string | undefined },
): FieldValue | undefined {
  if (text === '') return undefined;
  const { component, repetition } = separators;
  const repeats = repetition !== undefined && (text.includes(repetition) || (def?.repeat ?? 1) > 1);
  if (repeats) {
    // SPEC-Q-175: repetitions of a composite stay as their raw text, components included.
    return text.split(repetition);
  }
  const composite = def !== undefined && 'composite' in def ? def.composite : undefined;
  if (composite === undefined && !text.includes(component)) return text;
  const out: Record<string, string> = {};
  text.split(component).forEach((part, i) => {
    if (part !== '') setOwn(out, composite?.[i]?.id ?? componentId(i + 1), part);
  });
  return out;
}
